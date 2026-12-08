import {
  GATEWAY_ERRORS,
  PENTOS_HEADERS,
  requestPayload,
  bodyHashHex,
  verifyPayload,
  type AgentView,
  type Discovery,
  type GatewayError,
  type GatewayErrorCode,
  type Policy,
} from '@pentos/shared';
import {
  compileRoutes,
  findRoute,
  policyHash,
  validatePolicy,
  windowStart,
  WINDOW_SECS,
  PolicyHashMismatchError,
  type CompiledRoute,
} from './policy';
import { createStore, type PentosStore, type StoreConfig } from './store';
import { CosmWasmChainReader, RegistryCache, RegistryUnavailableError, type ChainReader } from './registry';
import { CometEventSource, RegistryWatcher, type EventSource } from './watcher';
import { buildReceipt, proofFor, type ReceiptLeaf, type UsageProof } from './receipts';
import { CosmWasmChainWriter, type ChainWriter, type OperatorConfig } from './operator';
import canonicalize from 'canonicalize';
import { sha256Hex } from '@pentos/shared';

export const QUOTA_PROBE_PATH = '/pentos/v1/quota';
export const DISCOVERY_PATH = '/.well-known/pentos.json';
export const ERROR_HEADER = 'X-Pentos-Error';
export const PROOF_PATH = /^\/pentos\/v1\/proof\/(\d{1,12})\/([0-9a-f]{64})$/;
/** GET: a human's units used in the current per_human window (console Usage screen). */
export const HUMAN_USAGE_PATH = /^\/pentos\/v1\/human\/([0-9a-f]{64})$/;
/** Public reads are open to any origin (the console runs elsewhere). */
export const PUBLIC_HEADERS: Record<string, string> = { 'access-control-allow-origin': '*' };

export function isPublicPath(path: string): boolean {
  return path === DISCOVERY_PATH || PROOF_PATH.test(path) || HUMAN_USAGE_PATH.test(path);
}

export interface HumanUsage {
  service_id: string;
  did_hash: string;
  window: string;
  used: number;
  quota: number;
  remaining: number;
  resets_at: number;
}

export interface PentosContext {
  serviceId: string;
  didHash: string;
  owner: string;
  agent: string;
  label: string;
  scopes: string[];
  /** units left in the shared human window after this request */
  remaining: number;
  /** unix seconds when the human window resets */
  resetsAt: number;
  /** null when the policy has no reputation floor (not queried) */
  reputation: number | null;
  route: string;
  cost: number;
}

export interface GuardRequest {
  method: string;
  /** request-target exactly as received: path plus query string */
  url: string;
  /** case-insensitive header lookup */
  header: (name: string) => string | undefined;
  /** the raw body bytes, before any parsing; null or empty for no body */
  body: Uint8Array | null;
}

export type GuardOutcome =
  | { kind: 'next'; ctx: PentosContext; headers: Record<string, string> }
  | { kind: 'respond'; status: number; headers: Record<string, string>; body: GatewayError | null };

export interface Logger {
  info(obj: object, msg?: string): void;
  warn(obj: object, msg?: string): void;
  error(obj: object, msg?: string): void;
}

export interface GuardOptions {
  policy: Policy;
  /** defaults to policy.service_id; must match it */
  serviceId?: string;
  chain?: { chainId: string; rpc: string; ws?: string; rest?: string };
  contract?: string;
  /** Upstash { url, token }, a redis:// URL, or a PentosStore instance */
  redis: StoreConfig;
  /** override the chain reader or the whole cache (tests, custom transports) */
  registry?: RegistryCache | ChainReader;
  /**
   * Epoch receipts (spec 11.6). epochSecs must equal the contract's epoch_secs.
   * With an operator, a timer posts each closed epoch unless auto is false.
   */
  receipts?: { epochSecs: number; auto?: boolean; checkEverySecs?: number };
  /** operator key for SubmitReceipt and Report, or a ChainWriter */
  operator?: OperatorConfig | ChainWriter;
  /**
   * Live revocation (spec 11.5): a websocket EventSource, or false to disable.
   * Defaults to a CometBFT subscription on chain.ws when set.
   */
  watch?: EventSource | false;
  watchOptions?: { pollMs?: number; activeWindowMs?: number; failClosedMs?: number };
  /**
   * Reports (spec 11.7). By default a report fires when one agent gets
   * scope_denied 3 times within 60 s (needs an operator), once per agent per cooldown.
   */
  reports?: {
    scopeDenied?: { count: number; windowSecs: number } | false;
    cooldownSecs?: number;
    /** also hand the evidence to your own storage */
    onEvidence?: (evidenceHash: string, json: string) => void | Promise<void>;
    /** called after an automatic report lands on-chain */
    onReport?: (r: { agent: string; reason: string; txHash: string; id: number; counted: boolean; evidenceHash: string }) => void;
  };
  freshnessSecs?: number;
  replayTtlSecs?: number;
  /** how long the usage hash is kept for receipts, default 7 days */
  usageTtlSecs?: number;
  docsUrl?: string;
  /** milliseconds clock, for tests */
  now?: () => number;
  logger?: Logger;
  /**
   * Skip the boot check against the on-chain policy hash. Only for unit tests:
   * production MUST refuse to start on mismatch (spec 11.3).
   */
  unsafeSkipBootCheck?: boolean;
  /** discovery gateway_pubkey when the boot check is skipped */
  gatewayPubkey?: string;
}

const HEX = (n: number) => new RegExp(`^[0-9a-f]{${n}}$`);
const PUBKEY = /^0[23][0-9a-f]{64}$/;
const NONCE = HEX(32);
const SIG = HEX(128);

const silent: Logger = { info() {}, warn() {}, error() {} };

export class PentosGuard {
  readonly serviceId: string;
  readonly policy: Policy;
  readonly policyHash: string;
  readonly registry: RegistryCache;
  private readonly routes: CompiledRoute[];
  private readonly now: () => number;
  private readonly log: Logger;
  private readonly freshness: number;
  private readonly replayTtl: number;
  private readonly usageTtl: number;
  private readonly epochSecs: number;
  private readonly docsUrl: string;
  private store?: PentosStore;
  private gatewayPubkey = '';
  private booted?: Promise<void>;
  readonly watcher?: RegistryWatcher;
  private writer?: ChainWriter;
  private receiptTimer?: ReturnType<typeof setInterval>;
  private lastPosted = -1;
  private readonly denials = new Map<string, number[]>();
  private readonly reportedAt = new Map<string, number>();
  /** background report/receipt promises, awaited by flush() (tests, shutdown) */
  private readonly pending = new Set<Promise<unknown>>();

  constructor(private readonly opts: GuardOptions) {
    this.policy = validatePolicy(opts.policy);
    this.serviceId = opts.serviceId ?? this.policy.service_id;
    if (this.serviceId !== this.policy.service_id) {
      throw new Error(`serviceId "${this.serviceId}" != policy.service_id "${this.policy.service_id}"`);
    }
    this.policyHash = policyHash(this.policy);
    this.routes = compileRoutes(this.policy);
    this.now = opts.now ?? Date.now;
    this.log = opts.logger ?? silent;
    this.freshness = opts.freshnessSecs ?? 60;
    this.replayTtl = opts.replayTtlSecs ?? 120;
    this.usageTtl = opts.usageTtlSecs ?? 7 * 86400;
    this.epochSecs = opts.receipts?.epochSecs ?? 600;
    this.docsUrl = opts.docsUrl ?? 'https://github.com/linoxbt/pentos/blob/main/docs/ERRORS.md';
    this.gatewayPubkey = opts.gatewayPubkey ?? '';
    if (opts.registry instanceof RegistryCache) this.registry = opts.registry;
    else {
      const reader =
        opts.registry ??
        (opts.chain?.rpc && opts.contract ? new CosmWasmChainReader(opts.chain.rpc, opts.contract) : undefined);
      if (!reader) throw new Error('pentosGuard needs chain.rpc and contract (or a registry)');
      this.registry = new RegistryCache(reader, { now: this.now });
    }
    const source =
      opts.watch === false
        ? undefined
        : opts.watch ?? (opts.chain?.ws && opts.contract ? new CometEventSource(opts.chain.ws, opts.contract, { log: this.log }) : undefined);
    if (source) {
      if (!opts.contract) throw new Error('watch needs contract');
      this.watcher = new RegistryWatcher(this.registry, source, {
        contract: opts.contract,
        now: this.now,
        log: this.log,
        ...opts.watchOptions,
      });
    }
  }

  /**
   * Connect the store and compare the local policy hash with Service.policy_hash
   * on-chain. Rejects with PolicyHashMismatchError on mismatch: callers must not
   * serve traffic then. Idempotent.
   */
  ready(): Promise<void> {
    this.booted ??= (async () => {
      this.store = await createStore(this.opts.redis);
      if (this.opts.unsafeSkipBootCheck) {
        this.log.warn({ service: this.serviceId }, 'pentos boot check skipped (tests only)');
        return;
      }
      const svc = await this.registry.reader.service(this.serviceId);
      if (!svc) throw new Error(`service "${this.serviceId}" is not registered on-chain (RegisterService first)`);
      if (svc.policy_hash !== this.policyHash) {
        throw new PolicyHashMismatchError(this.policyHash, svc.policy_hash, this.serviceId);
      }
      this.gatewayPubkey = svc.gateway_pubkey;
      this.log.info({ service: this.serviceId, policy_hash: this.policyHash }, 'pentos policy matches chain');
      if (this.opts.receipts && this.registry.reader.config) {
        const cfg = await this.registry.reader.config();
        if (cfg.epoch_secs !== this.epochSecs) {
          throw new Error(`receipts.epochSecs ${this.epochSecs} != contract epoch_secs ${cfg.epoch_secs}`);
        }
      }
    })().then(() =>
      this.startBackground().catch((e: Error) => this.log.error({ err: e.message }, 'pentos operator/watcher failed to start')),
    );
    return this.booted;
  }

  private async startBackground() {
    this.watcher?.start();
    const op = this.opts.operator;
    if (op) {
      if (typeof (op as ChainWriter).submitReceipt === 'function') this.writer = op as ChainWriter;
      else {
        if (!this.opts.chain?.rpc || !this.opts.contract) throw new Error('operator needs chain.rpc and contract');
        this.writer = await CosmWasmChainWriter.connect({ ...(op as OperatorConfig), rpc: this.opts.chain.rpc, contract: this.opts.contract });
      }
      if (this.opts.receipts && this.opts.receipts.auto !== false) {
        const every = (this.opts.receipts.checkEverySecs ?? 5) * 1000;
        this.receiptTimer = setInterval(() => this.track(this.postClosedEpochs()), every);
      }
    }
  }

  private track<T>(p: Promise<T>): Promise<T> {
    const q = p.catch((e: Error) => {
      this.log.error({ err: e.message }, 'pentos background task failed');
    });
    this.pending.add(q);
    void q.finally(() => this.pending.delete(q));
    return p;
  }

  /** Wait for background reports and receipts started so far. */
  async flush(): Promise<void> {
    await Promise.all([...this.pending]);
  }

  /** Stop the websocket, timers and the store connection. */
  async close(): Promise<void> {
    this.watcher?.stop();
    clearInterval(this.receiptTimer);
    await this.flush();
    await this.store?.close?.();
  }

  // ------------------------------------------------------------ receipts (11.6)

  private leavesKey(epoch: number) {
    return `pentos:l:${this.serviceId}:${epoch}`;
  }

  /** Post receipts for epochs that have closed since the last one posted. */
  async postClosedEpochs(): Promise<void> {
    const closed = this.currentEpoch() - 1;
    if (this.lastPosted < 0) {
      const v = await this.store!.get(`pentos:r:${this.serviceId}:last`);
      this.lastPosted = v ? Number(v) : closed - 1;
    }
    for (let e = Math.max(this.lastPosted + 1, closed - 5); e <= closed; e++) {
      await this.postReceipt(e);
      this.lastPosted = e;
      await this.store!.put(`pentos:r:${this.serviceId}:last`, String(e), 30 * 86400);
    }
  }

  /**
   * Build the epoch's Merkle tree, store the leaves for proofs (30 days) and post
   * SubmitReceipt. Returns null for an epoch with no usage (skipped).
   */
  async postReceipt(epoch: number): Promise<{ root: string; totalUnits: number; humans: number; txHash?: string } | null> {
    await this.ready();
    if (!this.writer) throw new Error('postReceipt needs an operator');
    const built = buildReceipt(await this.store!.hgetall(`pentos:u:${this.serviceId}:${epoch}`));
    if (!built) return null;
    await this.store!.put(this.leavesKey(epoch), JSON.stringify(built.leaves), 30 * 86400);
    const { root, totalUnits, humans } = built;
    try {
      const { txHash } = await this.writer.submitReceipt({
        service_id: this.serviceId,
        epoch,
        merkle_root: root,
        total_units: totalUnits,
        humans,
      });
      this.log.info({ epoch, root, totalUnits, humans, txHash }, 'pentos receipt posted');
      return { root, totalUnits, humans, txHash };
    } catch (e) {
      if (/ReceiptExists/.test(String((e as Error).message))) return { root, totalUnits, humans };
      throw e;
    }
  }

  /** GET /pentos/v1/proof/{epoch}/{did_hash} body, or null. */
  async proof(epoch: number, didHash: string): Promise<UsageProof | null> {
    await this.ready();
    const raw = await this.store!.get(this.leavesKey(epoch));
    if (!raw) return null;
    return proofFor(JSON.parse(raw) as ReceiptLeaf[], epoch, didHash.toLowerCase());
  }

  // ------------------------------------------------------------ reports (11.7)

  /**
   * Store the evidence, hash it and submit Report. The evidence JSON is RFC 8785
   * canonical, so anyone holding it can recompute evidence_hash.
   */
  async report(r: { agent: string; reason: string; evidence: unknown }): Promise<{ txHash: string; id: number; counted: boolean; evidenceHash: string }> {
    await this.ready();
    if (!this.writer) throw new Error('report needs an operator');
    const json = canonicalize({
      pentos: '1',
      service_id: this.serviceId,
      agent: r.agent.toLowerCase(),
      reason: r.reason,
      at: Math.floor(this.now() / 1000),
      evidence: r.evidence,
    })!;
    const evidenceHash = sha256Hex(json);
    await this.store!.put(`pentos:e:${this.serviceId}:${evidenceHash}`, json, 90 * 86400);
    await this.opts.reports?.onEvidence?.(evidenceHash, json);
    const res = await this.writer.report({ service_id: this.serviceId, agent_pubkey: r.agent.toLowerCase(), evidence_hash: evidenceHash });
    this.log.warn({ agent: r.agent.slice(0, 16), reason: r.reason, ...res }, 'pentos report submitted');
    return { ...res, evidenceHash };
  }

  /** Stored evidence JSON for a report, by its hash. */
  async evidence(hash: string): Promise<string | null> {
    await this.ready();
    return this.store!.get(`pentos:e:${this.serviceId}:${hash}`);
  }

  private noteScopeDenied(agent: string, line: object) {
    const rule = this.opts.reports?.scopeDenied ?? { count: 3, windowSecs: 60 };
    if (!rule || !this.writer) return;
    const t = this.now();
    const hits = (this.denials.get(agent) ?? []).filter((x) => t - x < rule.windowSecs * 1000);
    hits.push(t);
    this.denials.set(agent, hits);
    if (hits.length < rule.count) return;
    const cooldown = (this.opts.reports?.cooldownSecs ?? 600) * 1000;
    if (t - (this.reportedAt.get(agent) ?? -Infinity) < cooldown) return;
    this.reportedAt.set(agent, t);
    this.denials.delete(agent);
    this.track(
      this.report({
        agent,
        reason: 'scope_denied',
        evidence: { rule: `${rule.count} scope_denied in ${rule.windowSecs}s`, times: hits.map((h) => Math.floor(h / 1000)), last: line },
      }).then((r) => this.opts.reports?.onReport?.({ agent, reason: 'scope_denied', ...r })),
    );
  }

  /**
   * Unauthenticated routes every adapter serves before the guard:
   * GET /.well-known/pentos.json and GET /pentos/v1/proof/{epoch}/{did_hash}.
   */
  async publicRoute(method: string, url: string): Promise<{ status: number; body: unknown } | null> {
    if (method.toUpperCase() !== 'GET') return null;
    const path = url.split('?')[0] ?? '';
    if (path === DISCOVERY_PATH) {
      await this.ready().catch(() => {});
      return { status: 200, body: this.discovery() };
    }
    const m = PROOF_PATH.exec(path);
    if (m) {
      const p = await this.proof(Number(m[1]), m[2]!).catch(() => null);
      return p ? { status: 200, body: p } : { status: 404, body: { error: 'no_proof' } };
    }
    const h = HUMAN_USAGE_PATH.exec(path);
    if (h) {
      const u = await this.humanUsage(h[1]!).catch(() => null);
      return u ? { status: 200, body: u } : { status: 503, body: { error: 'store_unavailable' } };
    }
    return null;
  }

  /**
   * Clear this service's quota counters (pentos:qh and pentos:qa), so a demo can
   * run again the same day. Usage hashes and stored leaves are kept: receipts
   * still match what was served.
   */
  async resetQuotas(): Promise<number> {
    await this.ready();
    const a = await this.store!.deletePrefix(`pentos:qh:${this.serviceId}:`);
    const b = await this.store!.deletePrefix(`pentos:qa:${this.serviceId}:`);
    return a + b;
  }

  /**
   * Units a human (did_hash) has used in the current per_human window. The
   * same counts are published per epoch in receipts, so this reveals nothing new.
   */
  async humanUsage(didHashHex: string): Promise<HumanUsage> {
    await this.ready();
    const nowSecs = Math.floor(this.now() / 1000);
    const hw = this.policy.per_human.window;
    const hStart = windowStart(nowSecs, hw);
    const key = `pentos:qh:${this.serviceId}:${didHashHex}:${hStart}`;
    const { human } = await this.store!.peek(key, key);
    const quota = this.policy.per_human.units;
    return {
      service_id: this.serviceId,
      did_hash: didHashHex,
      window: hw,
      used: human,
      quota,
      remaining: Math.max(0, quota - human),
      resets_at: hStart + WINDOW_SECS[hw],
    };
  }

  /** GET /.well-known/pentos.json body (spec 11.9). */
  discovery(): Discovery {
    return {
      pentos: '1',
      service_id: this.serviceId,
      chain_id: this.opts.chain?.chainId ?? '',
      contract: this.opts.contract ?? '',
      policy_hash: this.policyHash,
      policy: this.policy,
      gateway_pubkey: this.gatewayPubkey,
    };
  }

  /** Read usage for receipts (spec 11.6): did_hash -> units for one epoch. */
  async usage(epoch: number): Promise<Record<string, string>> {
    await this.ready();
    return this.store!.hgetall(`pentos:u:${this.serviceId}:${epoch}`);
  }

  currentEpoch(): number {
    return Math.floor(this.now() / 1000 / this.epochSecs);
  }

  private fail(
    code: GatewayErrorCode,
    extra: Partial<GatewayError> = {},
    headers: Record<string, string> = {},
  ): GuardOutcome {
    return {
      kind: 'respond',
      status: GATEWAY_ERRORS[code],
      headers: { ...headers, [ERROR_HEADER]: code },
      body: { error: code, ...extra, docs: `${this.docsUrl}#${code}` },
    };
  }

  /** Run the pipeline (spec 11.1). Never throws for request problems. */
  async handle(req: GuardRequest): Promise<GuardOutcome> {
    try {
      await this.ready();
    } catch (e) {
      this.log.error({ err: (e as Error).message }, 'pentos guard not ready');
      return this.fail('registry_unavailable');
    }
    try {
      return await this.pipeline(req);
    } catch (e) {
      if (e instanceof RegistryUnavailableError) {
        this.log.warn({ err: e.message }, 'registry unavailable, failing closed');
        return this.fail('registry_unavailable');
      }
      throw e;
    }
  }

  private async pipeline(req: GuardRequest): Promise<GuardOutcome> {
    const store = this.store!;
    const method = req.method.toUpperCase();

    // 1. headers
    const agentHdr = req.header(PENTOS_HEADERS.agent)?.trim().toLowerCase();
    const tsHdr = req.header(PENTOS_HEADERS.ts)?.trim();
    const nonce = req.header(PENTOS_HEADERS.nonce)?.trim().toLowerCase();
    const sig = req.header(PENTOS_HEADERS.sig)?.trim().toLowerCase();
    if (!agentHdr || !tsHdr || !nonce || !sig) return this.fail('missing_headers');
    const agentShort = agentHdr.slice(0, 16);

    // 2. freshness
    const nowSecs = Math.floor(this.now() / 1000);
    const ts = /^\d{1,12}$/.test(tsHdr) ? Number(tsHdr) : NaN;
    if (!Number.isFinite(ts) || Math.abs(nowSecs - ts) > this.freshness) {
      return this.fail('stale_request', { agent: agentShort });
    }

    // 3. signature, before the replay write so forged requests cannot burn nonces
    if (!PUBKEY.test(agentHdr) || !NONCE.test(nonce) || !SIG.test(sig)) {
      return this.fail('bad_signature', { agent: agentShort });
    }
    let payload: string;
    try {
      payload = requestPayload({
        serviceId: this.serviceId,
        method,
        pathAndQuery: req.url,
        bodySha256Hex: bodyHashHex(req.body ?? new Uint8Array()),
        ts,
        nonceHex: nonce,
      });
    } catch {
      return this.fail('bad_signature', { agent: agentShort });
    }
    if (!verifyPayload(agentHdr, payload, sig)) return this.fail('bad_signature', { agent: agentShort });

    // 4. replay
    if (!(await store.claimNonce(`pentos:n:${agentHdr}:${nonce}`, this.replayTtl))) {
      return this.fail('replayed', { agent: agentShort });
    }

    // 5. registry (fail closed when neither the websocket nor polling has worked for 30 s)
    if (this.watcher && !this.watcher.healthy()) throw new RegistryUnavailableError('no websocket and polling failing');
    const view = await this.registry.agent(agentHdr);
    if (!view) return this.fail('unknown_agent', { agent: agentShort });
    const principal = view.did_hash.slice(0, 8);
    const who = { agent: agentShort, principal };
    if (!view.valid) {
      if (view.reason === 'unbound') {
        if (this.policy.require_bound) return this.fail('principal_unbound', who);
      } else {
        return this.fail(view.reason ?? 'revoked', who);
      }
    }

    const path = req.url.split('?')[0] || '/';
    const hw = this.policy.per_human.window;
    const hStart = windowStart(nowSecs, hw);
    const resetsAt = hStart + WINDOW_SECS[hw];
    const humanKey = `pentos:qh:${this.serviceId}:${view.did_hash}:${hStart}`;
    const aw = this.policy.per_agent?.window ?? hw;
    const aStart = windowStart(nowSecs, aw);
    const agentKey = `pentos:qa:${this.serviceId}:${agentHdr}:${aStart}`;
    const humanLimit = this.policy.per_human.units;
    const agentLimit = this.policy.per_agent?.units ?? 0;
    const quotaHeaders = (used: number) => ({
      [PENTOS_HEADERS.remaining]: String(Math.max(0, humanLimit - used)),
      [PENTOS_HEADERS.resetsAt]: String(resetsAt),
      [PENTOS_HEADERS.principal]: principal,
    });

    // HEAD on a route the policy does not cover is a quota probe (SDK quota()).
    const route = findRoute(this.routes, method, path);
    if (!route && method === 'HEAD') {
      const { human } = await store.peek(humanKey, agentKey);
      return { kind: 'respond', status: 204, headers: quotaHeaders(human), body: null };
    }

    // 6. policy
    if (!route) return this.fail('route_not_in_policy', who);
    if (!view.scopes.includes(route.scope)) {
      this.noteScopeDenied(agentHdr, { method, path, route: route.key, scope: route.scope, ts });
      return this.fail('scope_denied', who);
    }
    let reputation: number | null = null;
    if (this.policy.min_reputation > 0) {
      reputation = (await this.registry.reputation(view.owner)).score;
      if (reputation < this.policy.min_reputation) return this.fail('low_reputation', who);
    }

    // 7. quota (atomic, shared per human)
    const ttlSecs = Math.max(WINDOW_SECS[hw], WINDOW_SECS[aw]) + 60;
    const q = await store.consume({ humanKey, agentKey, cost: route.cost, humanLimit, agentLimit, ttlSecs });
    if (!q.ok) {
      const code = q.which === 'agent' ? 'agent_quota_exhausted' : 'human_quota_exhausted';
      const hdrs = quotaHeaders(q.human);
      if (q.which === 'agent') {
        const aReset = aStart + WINDOW_SECS[aw];
        return this.fail(code, { ...who, remaining: 0, resets_at: aReset }, { ...hdrs, [PENTOS_HEADERS.resetsAt]: String(aReset) });
      }
      return this.fail(code, { ...who, remaining: 0, resets_at: resetsAt }, hdrs);
    }

    // 8. account (receipts read this hash at each epoch boundary)
    if (route.cost > 0) {
      const epoch = Math.floor(nowSecs / this.epochSecs);
      await store.account(`pentos:u:${this.serviceId}:${epoch}`, view.did_hash, route.cost, this.usageTtl);
    }

    // 9. headers out
    const ctx: PentosContext = {
      serviceId: this.serviceId,
      didHash: view.did_hash,
      owner: view.owner,
      agent: agentHdr,
      label: view.label,
      scopes: view.scopes,
      remaining: Math.max(0, humanLimit - q.human),
      resetsAt,
      reputation,
      route: route.key,
      cost: route.cost,
    };
    return { kind: 'next', ctx, headers: quotaHeaders(q.human) };
  }
}

/** Create a guard (spec 11.9). Call `await guard.ready()` at boot to enforce the policy hash check. */
export function pentosGuard(opts: GuardOptions): PentosGuard {
  return new PentosGuard(opts);
}

/** Create a guard and run the boot check; rejects on policy hash mismatch. */
export async function createPentosGuard(opts: GuardOptions): Promise<PentosGuard> {
  const g = new PentosGuard(opts);
  await g.ready();
  return g;
}

export type { AgentView };
