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
  type ServiceView, defaultMinFee } from '@pentos/shared';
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
import { createStore, type PentosStore, type QuotaArgs, type StoreConfig } from './store';
import { CosmWasmChainReader, RegistryCache, RegistryUnavailableError, withTimeout, type ChainReader, type CachedAgentView } from './registry';
import { CometEventSource, RegistryWatcher, type EventSource } from './watcher';
import { buildReceipt, ProofIndex, type BuiltReceipt, type ReceiptLeaf, type UsageProof } from './receipts';
import { CosmWasmChainWriter, type ChainWriter, type OperatorConfig } from './operator';
import { jsonLogger, requestIdFrom, silentLogger, type Logger } from './log';
import canonicalize from 'canonicalize';
import { sha256Hex } from '@pentos/shared';

export type { Logger };

export const QUOTA_PROBE_PATH = '/pentos/v1/quota';
export const DISCOVERY_PATH = '/.well-known/pentos.json';
export const ERROR_HEADER = 'X-Pentos-Error';
export const REQUEST_ID_HEADER = 'x-request-id';
export const PROOF_PATH = /^\/pentos\/v1\/proof\/(\d{1,12})\/([0-9a-f]{64})$/;
/** GET: a human's units used in the current per_human window (console Usage screen). */
export const HUMAN_USAGE_PATH = /^\/pentos\/v1\/human\/([0-9a-f]{64})$/;
/** Public reads are open to any origin (the console runs elsewhere). */
export const PUBLIC_HEADERS: Record<string, string> = { 'access-control-allow-origin': '*' };
/** Default cap on a request body read before authentication: 1 MiB. */
export const DEFAULT_MAX_BODY_BYTES = 1024 * 1024;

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
  /** the request id (from x-request-id or generated), echoed in the response */
  requestId?: string;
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

export interface PublicResponse {
  status: number;
  body: unknown;
  /** CORS and cache headers for this response */
  headers?: Record<string, string>;
}

type ComponentState = 'off' | 'starting' | 'ok' | 'error';

export interface GuardHealth {
  /** false whenever the guard is failing closed or a background worker is broken */
  ok: boolean;
  /** true when requests can be served (boot done, policy matches, registry healthy) */
  serving: boolean;
  boot: { state: 'idle' | 'booting' | 'ok' | 'failed'; error?: string; failures: number; retryAt?: number };
  policy: { state: 'unchecked' | 'ok' | 'mismatch'; local: string; onChain?: string; error?: string };
  watcher: ReturnType<RegistryWatcher['status']> | null;
  operator: { state: ComponentState; address?: string; error?: string };
  receipts: { state: ComponentState; lastPosted?: number; lastRunAt?: number; error?: string };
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
   * An epoch is posted graceSecs (default 30) after it closes, so requests that
   * straddled the boundary are counted; only one instance posts (store lock).
   */
  receipts?: { epochSecs: number; auto?: boolean; checkEverySecs?: number; graceSecs?: number; lockTtlSecs?: number };
  /** operator key for SubmitReceipt and Report, or a ChainWriter */
  operator?: OperatorConfig | ChainWriter;
  /**
   * Live revocation (spec 11.5): a websocket EventSource, or false to disable.
   * Defaults to a CometBFT subscription on chain.ws when set.
   */
  watch?: EventSource | false;
  watchOptions?: { pollMs?: number; activeWindowMs?: number; failClosedMs?: number; maxPollAgents?: number; pollConcurrency?: number };
  /**
   * Reports (spec 11.7). By default a report fires when one agent gets
   * scope_denied 3 times within 60 s (needs an operator), once per agent per
   * cooldown. Counters, the last `evidenceLines` request lines and the cooldown
   * live in the store, so they are shared by every instance.
   */
  reports?: {
    scopeDenied?: { count: number; windowSecs: number } | false;
    cooldownSecs?: number;
    /** request log lines kept per agent as evidence, default 10 */
    evidenceLines?: number;
    /** also hand the evidence to your own storage */
    onEvidence?: (evidenceHash: string, json: string) => void | Promise<void>;
    /** called after an automatic report lands on-chain */
    onReport?: (r: { agent: string; reason: string; txHash: string; id: number; counted: boolean; evidenceHash: string }) => void;
  };
  /** accepted clock difference |now - ts|, default 60 s */
  freshnessSecs?: number;
  /** clock skew allowed between gateway instances when sizing the replay TTL, default 5 s */
  skewSecs?: number;
  /** nonce lifetime; must be >= 2 x freshnessSecs + 1, default 2 x freshness + skew + 1 */
  replayTtlSecs?: number;
  /** how long the usage hash is kept for receipts, default 7 days */
  usageTtlSecs?: number;
  /** overall time budget for the registry step of one request, default 8000 ms (then 503) */
  registryBudgetMs?: number;
  /** cap on a request body the adapters read before auth, default 1 MiB (413 above) */
  maxBodyBytes?: number;
  /**
   * Serve GET /pentos/v1/human/{did_hash} without a signature (the console's
   * Usage screen). It is a public, pseudonymous read: anyone who knows a
   * did_hash can see that human's units used in the current window. Default true.
   */
  publicHumanUsage?: boolean;
  docsUrl?: string;
  /** milliseconds clock, for tests */
  now?: () => number;
  /** a pino instance or anything with info/warn/error(obj, msg); false to silence. Default: JSON lines (see jsonLogger). */
  logger?: Logger | false;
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
const DAY = 86400;

/** What settle() needs to undo a charge. */
interface Charge {
  args: QuotaArgs;
  epoch: number;
}

export class PentosGuard {
  readonly serviceId: string;
  readonly policy: Policy;
  readonly policyHash: string;
  readonly registry: RegistryCache;
  /** body cap the adapters enforce before auth */
  readonly maxBodyBytes: number;
  private readonly routes: CompiledRoute[];
  private readonly now: () => number;
  private readonly log: Logger;
  private readonly freshness: number;
  private readonly replayTtl: number;
  private readonly usageTtl: number;
  private readonly epochSecs: number;
  private readonly receiptGrace: number;
  private readonly registryBudget: number;
  private readonly docsUrl: string;
  /** built proof trees by epoch, most recently used last */
  private readonly proofIndexes = new Map<number, ProofIndex>();
  private readonly proofBuilds = new Map<number, Promise<ProofIndex | null>>();
  private store?: PentosStore;
  private gatewayPubkey = '';
  private service?: ServiceView;
  readonly watcher?: RegistryWatcher;
  private writer?: ChainWriter;
  private receiptTimer?: ReturnType<typeof setInterval>;
  private writerRetry?: ReturnType<typeof setTimeout>;
  private receiptRunning = false;
  private bgStarted = false;
  private closed = false;
  /** background report/receipt promises, awaited by flush() (tests, shutdown) */
  private readonly pending = new Set<Promise<unknown>>();
  private readonly charges = new WeakMap<PentosContext, Charge>();

  // boot (B7): a failed boot is retried with backoff instead of cached forever
  private booted?: Promise<void>;
  private bootState: GuardHealth['boot']['state'] = 'idle';
  private bootError?: string;
  private bootFailures = 0;
  private bootRetryAt = 0;

  private policyState: GuardHealth['policy'] = { state: 'unchecked', local: '' };
  private operatorState: GuardHealth['operator'] = { state: 'off' };
  private receiptState: GuardHealth['receipts'] = { state: 'off' };

  constructor(private readonly opts: GuardOptions) {
    this.policy = validatePolicy(opts.policy);
    this.serviceId = opts.serviceId ?? this.policy.service_id;
    if (this.serviceId !== this.policy.service_id) {
      throw new Error(`serviceId "${this.serviceId}" != policy.service_id "${this.policy.service_id}"`);
    }
    this.policyHash = policyHash(this.policy);
    this.policyState = { state: 'unchecked', local: this.policyHash };
    this.routes = compileRoutes(this.policy);
    this.now = opts.now ?? Date.now;
    this.log = opts.logger === false ? silentLogger : (opts.logger ?? jsonLogger());
    this.freshness = opts.freshnessSecs ?? 60;
    const skew = opts.skewSecs ?? 5;
    this.replayTtl = opts.replayTtlSecs ?? 2 * this.freshness + skew + 1;
    // A ts is accepted from now-F to now+F, so the same signed request stays
    // replayable for 2F seconds: the nonce must outlive that span.
    if (!(this.replayTtl >= 2 * this.freshness + 1)) {
      throw new Error(`replayTtlSecs (${this.replayTtl}) must be >= 2 x freshnessSecs + 1 (${2 * this.freshness + 1})`);
    }
    this.usageTtl = opts.usageTtlSecs ?? 7 * DAY;
    this.epochSecs = opts.receipts?.epochSecs ?? 600;
    this.receiptGrace = opts.receipts?.graceSecs ?? 30;
    this.registryBudget = opts.registryBudgetMs ?? 8000;
    this.maxBodyBytes = opts.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
    this.docsUrl = opts.docsUrl ?? 'https://github.com/linoxbt/Pentos/blob/main/docs/ERRORS.md';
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
        onPolicyUpdate: (sid, hash) => this.onPolicyUpdate(sid, hash),
        onPoll: opts.unsafeSkipBootCheck ? undefined : () => this.recheckPolicy(),
        ...opts.watchOptions,
      });
    }
  }

  // ------------------------------------------------------------ boot and health

  /**
   * Connect the store and compare the local policy hash with Service.policy_hash
   * on-chain. Rejects with PolicyHashMismatchError on mismatch: callers must not
   * serve traffic then. A failed boot is retried by the next call after a
   * backoff (1 s doubling to 30 s); calls inside the backoff get the same
   * rejection. Idempotent once it succeeds.
   */
  ready(): Promise<void> {
    if (this.booted && (this.bootState !== 'failed' || this.now() < this.bootRetryAt)) return this.booted;
    this.bootState = 'booting';
    this.booted = this.boot().then(
      () => {
        this.bootState = 'ok';
        this.bootError = undefined;
        this.bootFailures = 0;
        this.startBackground();
      },
      (e: Error) => {
        this.bootState = 'failed';
        this.bootError = e.message;
        this.bootFailures++;
        this.bootRetryAt = this.now() + Math.min(30_000, 1000 * 2 ** (this.bootFailures - 1));
        this.log.error({ err: e.message, failures: this.bootFailures, retry_in_ms: this.bootRetryAt - this.now() }, 'pentos boot failed');
        throw e;
      },
    );
    return this.booted;
  }

  private async boot(): Promise<void> {
    this.store ??= await createStore(this.opts.redis);
    if (this.opts.unsafeSkipBootCheck) {
      this.log.warn({ service: this.serviceId }, 'pentos boot check skipped (tests only)');
      return;
    }
    const svc = await withTimeout(this.registry.reader.service(this.serviceId), this.registryBudget, 'service query');
    if (!svc) throw new Error(`service "${this.serviceId}" is not registered on-chain (RegisterService first)`);
    if (svc.policy_hash !== this.policyHash) {
      this.policyState = { state: 'mismatch', local: this.policyHash, onChain: svc.policy_hash };
      throw new PolicyHashMismatchError(this.policyHash, svc.policy_hash, this.serviceId);
    }
    this.service = svc;
    this.policyState = { state: 'ok', local: this.policyHash, onChain: svc.policy_hash };
    this.gatewayPubkey = svc.gateway_pubkey;
    this.log.info({ service: this.serviceId, policy_hash: this.policyHash }, 'pentos policy matches chain');
    if (this.opts.receipts && this.registry.reader.config) {
      const cfg = await withTimeout(this.registry.reader.config(), this.registryBudget, 'config query');
      if (cfg.epoch_secs !== this.epochSecs) {
        throw new Error(`receipts.epochSecs ${this.epochSecs} != contract epoch_secs ${cfg.epoch_secs}`);
      }
    }
  }

  /** Per-component state: boot, policy, watcher, operator, receipts. */
  health(): GuardHealth {
    const watcher = this.watcher?.status() ?? null;
    const serving = this.bootState === 'ok' && this.policyState.state !== 'mismatch' && (watcher?.healthy ?? true);
    const broken = (s: ComponentState) => s === 'error';
    return {
      ok: serving && !broken(this.operatorState.state) && !broken(this.receiptState.state) && (watcher ? watcher.websocket || watcher.healthy : true),
      serving,
      boot: {
        state: this.bootState,
        failures: this.bootFailures,
        ...(this.bootError ? { error: this.bootError } : {}),
        ...(this.bootState === 'failed' ? { retryAt: this.bootRetryAt } : {}),
      },
      policy: { ...this.policyState },
      watcher,
      operator: { ...this.operatorState },
      receipts: { ...this.receiptState },
    };
  }

  /** Start the watcher and the operator (receipts, reports). Errors land in health() and are retried. */
  private startBackground() {
    if (this.bgStarted || this.closed) return;
    this.bgStarted = true;
    try {
      this.watcher?.start();
    } catch (e) {
      this.log.error({ err: (e as Error).message }, 'pentos watcher failed to start');
    }
    if (this.opts.operator) void this.startWriter(0);
  }

  private async startWriter(attempt: number): Promise<void> {
    if (this.closed) return;
    const op = this.opts.operator!;
    this.operatorState = { state: 'starting' };
    let writer: ChainWriter;
    try {
      if (typeof (op as ChainWriter).submitReceipt === 'function') writer = op as ChainWriter;
      else {
        if (!this.opts.chain?.rpc || !this.opts.contract) throw new Error('operator needs chain.rpc and contract');
        writer = await withTimeout(
          CosmWasmChainWriter.connect({
            ...(op as OperatorConfig),
            minFee: (op as OperatorConfig).minFee ?? defaultMinFee(this.opts.chain.chainId),
            rpc: this.opts.chain.rpc,
            contract: this.opts.contract,
          }),
          30_000,
          'operator connect',
        );
      }
    } catch (e) {
      const delay = Math.min(60_000, 1000 * 2 ** attempt);
      this.operatorState = { state: 'error', error: (e as Error).message };
      this.log.error({ err: (e as Error).message, retry_in_ms: delay }, 'pentos operator failed to start');
      if (!this.closed) this.writerRetry = setTimeout(() => void this.startWriter(attempt + 1), delay);
      return;
    }
    // receipts and reports are Unauthorized unless the key is Service.operator
    if (this.service && this.service.operator !== writer.address) {
      const error = `operator address ${writer.address} is not Service.operator ${this.service.operator}: receipts and reports disabled`;
      this.operatorState = { state: 'error', address: writer.address, error };
      this.log.error({ service: this.serviceId }, error);
      return;
    }
    this.writer = writer;
    this.operatorState = { state: 'ok', address: writer.address };
    if (this.opts.receipts && this.opts.receipts.auto !== false) {
      this.receiptState = { state: 'ok' };
      const every = (this.opts.receipts.checkEverySecs ?? 5) * 1000;
      this.receiptTimer = setInterval(() => {
        if (!this.receiptRunning) void this.track(this.postClosedEpochs());
      }, every);
    }
  }

  private track<T>(p: Promise<T>): Promise<T> {
    const q = p.catch((e: Error) => {
      this.log.error({ err: e?.message ?? String(e) }, 'pentos background task failed');
    });
    this.pending.add(q);
    void q.finally(() => this.pending.delete(q));
    return p;
  }

  /** Wait for background reports and receipts started so far. */
  async flush(): Promise<void> {
    while (this.pending.size) await Promise.all([...this.pending]);
  }

  /** Stop the websocket, timers and the store connection. */
  async close(): Promise<void> {
    this.closed = true;
    this.watcher?.stop();
    clearInterval(this.receiptTimer);
    clearTimeout(this.writerRetry);
    await this.flush();
    await this.store?.close?.();
  }

  // ------------------------------------------------------------ policy updates

  private onPolicyUpdate(serviceId: string, hash: string | undefined) {
    if (serviceId !== this.serviceId) return;
    if (hash) this.setPolicyOnChain(hash);
    if (!this.opts.unsafeSkipBootCheck) void this.track(this.recheckPolicy());
  }

  private setPolicyOnChain(onChain: string) {
    const was = this.policyState.state;
    if (onChain === this.policyHash) {
      this.policyState = { state: 'ok', local: this.policyHash, onChain };
      if (was === 'mismatch') this.log.warn({ service: this.serviceId, policy_hash: onChain }, 'pentos policy matches chain again, serving');
    } else {
      this.policyState = { state: 'mismatch', local: this.policyHash, onChain };
      if (was !== 'mismatch') {
        this.log.error(
          { service: this.serviceId, local: this.policyHash, on_chain: onChain },
          'pentos policy changed on-chain and no longer matches: failing closed (503) until it matches again',
        );
      }
    }
  }

  /** Re-read Service.policy_hash (policy_update events and every poll). */
  private async recheckPolicy(): Promise<void> {
    const svc = await withTimeout(this.registry.reader.service(this.serviceId), this.registryBudget, 'service query');
    if (!svc) throw new Error(`service "${this.serviceId}" is no longer registered`);
    this.service = svc;
    this.setPolicyOnChain(svc.policy_hash);
  }

  // ------------------------------------------------------------ receipts (11.6)

  private leavesKey(epoch: number) {
    return `pentos:l:${this.serviceId}:${epoch}`;
  }
  private snapshotKey(epoch: number) {
    return `pentos:ls:${this.serviceId}:${epoch}`;
  }
  private get lastKey() {
    return `pentos:r:${this.serviceId}:last`;
  }

  /** Latest epoch that closed at least graceSecs ago. */
  private postableEpoch(): number {
    return Math.floor((this.now() / 1000 - this.receiptGrace) / this.epochSecs) - 1;
  }

  /**
   * Post receipts for every epoch that closed (plus the grace delay) since the
   * last one posted, oldest first, as far back as usage is kept. Overlapping
   * calls are skipped, and a lock in the store lets only one instance post.
   */
  async postClosedEpochs(): Promise<void> {
    if (this.receiptRunning) return;
    this.receiptRunning = true;
    try {
      await this.ready();
      const store = this.store!;
      const lockKey = `pentos:rlock:${this.serviceId}`;
      const token = globalThis.crypto.randomUUID();
      const ttl = this.opts.receipts?.lockTtlSecs ?? 120;
      const mine = store.claim ? await store.claim(lockKey, token, ttl) : await store.claimNonce(lockKey, ttl);
      if (!mine) return; // another instance is posting
      try {
        await this.postEpochs(store);
        this.receiptState = { ...this.receiptState, state: 'ok', lastRunAt: this.now(), error: undefined };
      } catch (e) {
        this.receiptState = { ...this.receiptState, state: 'error', lastRunAt: this.now(), error: (e as Error).message };
        throw e;
      } finally {
        await store.release?.(lockKey, token);
      }
    } finally {
      this.receiptRunning = false;
    }
  }

  private async postEpochs(store: PentosStore): Promise<void> {
    const closed = this.postableEpoch();
    const oldest = closed - Math.floor(this.usageTtl / this.epochSecs) + 1; // usage before this has expired
    const raw = await store.get(this.lastKey);
    const last = raw === null ? null : Number(raw);
    // first run ever (no marker): look back one day, not the whole usage TTL, to bound store reads
    let from = last === null ? Math.max(oldest, closed - Math.ceil(DAY / this.epochSecs) + 1) : last + 1;
    if (from < oldest) {
      this.log.error(
        { service: this.serviceId, from_epoch: from, to_epoch: oldest - 1 },
        'pentos receipts: epochs were never posted and their usage has expired (gap)',
      );
      from = oldest;
    }
    for (let e = Math.max(from, 0); e <= closed; e++) {
      await this.postReceipt(e); // throws on failure: retried from this epoch next run
      await store.put(this.lastKey, String(e), Math.max(30 * DAY, this.usageTtl * 2));
      this.receiptState = { ...this.receiptState, lastPosted: e };
    }
  }

  /** The epoch's usage, snapshotted once so retries post exactly the same leaves. */
  private async snapshot(epoch: number): Promise<BuiltReceipt | null> {
    const store = this.store!;
    const snap = await store.get(this.snapshotKey(epoch));
    if (snap !== null) return buildReceipt(JSON.parse(snap) as Record<string, string>);
    const usage = await store.hgetall(`pentos:u:${this.serviceId}:${epoch}`);
    const built = buildReceipt(usage);
    if (built) await store.put(this.snapshotKey(epoch), JSON.stringify(usage), 30 * DAY);
    return built;
  }

  /**
   * Snapshot the epoch's usage, post SubmitReceipt and, only once the chain has
   * the same root, store the leaves for proofs (30 days). Returns null for an
   * epoch with no usage (skipped). On ReceiptExists the on-chain root is
   * compared with the local one: local leaves are kept only if they match.
   */
  async postReceipt(
    epoch: number,
  ): Promise<{ root: string; totalUnits: number; humans: number; txHash?: string; exists?: boolean; mismatch?: boolean } | null> {
    await this.ready();
    if (!this.writer) throw new Error('postReceipt needs an operator');
    const built = await this.snapshot(epoch);
    if (!built) return null;
    const { root, totalUnits, humans } = built;
    const keepLeaves = () => this.store!.put(this.leavesKey(epoch), JSON.stringify(built.leaves), 30 * DAY);
    let txHash: string;
    try {
      ({ txHash } = await this.writer.submitReceipt({ service_id: this.serviceId, epoch, merkle_root: root, total_units: totalUnits, humans }));
    } catch (e) {
      if (!/ReceiptExists/.test(String((e as Error).message))) throw e;
      const onChain = this.registry.reader.receipt ? await this.registry.reader.receipt(this.serviceId, epoch) : undefined;
      if (onChain && onChain.merkle_root === root) {
        if ((await this.store!.get(this.leavesKey(epoch))) === null) await keepLeaves();
        this.log.info({ epoch, root }, 'pentos receipt already posted with the same root');
        return { root, totalUnits, humans, exists: true };
      }
      if (onChain === undefined && (await this.store!.get(this.leavesKey(epoch))) !== null) {
        // cannot read receipts back; leaves stored after an earlier confirmed submit stand
        return { root, totalUnits, humans, exists: true };
      }
      this.log.error(
        { epoch, local_root: root, on_chain_root: onChain?.merkle_root ?? null },
        'pentos receipt already exists with a different (or unverifiable) root: local leaves NOT stored, proofs for this epoch unavailable',
      );
      return { root, totalUnits, humans, exists: true, mismatch: true };
    }
    await keepLeaves();
    this.log.info({ epoch, root, totalUnits, humans, txHash }, 'pentos receipt posted');
    return { root, totalUnits, humans, txHash };
  }

  /**
   * GET /pentos/v1/proof/{epoch}/{did_hash} body, or null when there is no such
   * proof. Throws when the store cannot be read. The endpoint is public, so an
   * epoch's tree is built once: every human's proof is then kept in the store
   * (30 days, like the leaves), and later requests on any instance are one small
   * read. A few recent epochs also stay built in memory.
   */
  async proof(epoch: number, didHash: string): Promise<UsageProof | null> {
    await this.ready();
    const did = didHash.toLowerCase();
    const mem = this.proofIndexes.get(epoch);
    if (mem) {
      this.proofIndexes.delete(epoch); // most recently used last
      this.proofIndexes.set(epoch, mem);
      return mem.get(did);
    }
    const kept = await this.store!.get(this.proofKey(epoch, did));
    if (kept) return JSON.parse(kept) as UsageProof;
    if ((await this.store!.get(this.proofsBuiltKey(epoch))) !== null) return null; // built: not in this epoch
    const idx = await this.buildProofs(epoch);
    return idx ? idx.get(did) : null;
  }

  private proofKey(epoch: number, did: string) {
    return `pentos:pf:${this.serviceId}:${epoch}:${did}`;
  }
  private proofsBuiltKey(epoch: number) {
    return `pentos:pb:${this.serviceId}:${epoch}`;
  }

  /** Build an epoch's tree once per instance at a time, and keep every proof in the store. */
  private buildProofs(epoch: number): Promise<ProofIndex | null> {
    const running = this.proofBuilds.get(epoch);
    if (running) return running;
    const p = (async () => {
      const raw = await this.store!.get(this.leavesKey(epoch));
      if (!raw) return null;
      const leaves = JSON.parse(raw) as ReceiptLeaf[];
      const idx = new ProofIndex(leaves, epoch);
      this.proofIndexes.set(epoch, idx);
      while (this.proofIndexes.size > 8) this.proofIndexes.delete(this.proofIndexes.keys().next().value!);
      void (async () => {
        for (let i = 0; i < leaves.length; i += 64) {
          await Promise.all(
            leaves.slice(i, i + 64).map((l) => this.store!.put(this.proofKey(epoch, l.did_hash), JSON.stringify(idx.get(l.did_hash)), 30 * DAY)),
          );
        }
        await this.store!.put(this.proofsBuiltKey(epoch), '1', 30 * DAY);
      })().catch((err) => this.log.warn({ epoch, err: String((err as Error)?.message ?? err) }, 'pentos could not keep built proofs'));
      return idx;
    })().finally(() => this.proofBuilds.delete(epoch));
    this.proofBuilds.set(epoch, p);
    return p;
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
    await this.store!.put(`pentos:e:${this.serviceId}:${evidenceHash}`, json, 90 * DAY);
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

  /**
   * Count a scope_denied in the store (shared by every instance), keep the
   * last N request lines, and report once the rule trips. The cooldown is a
   * SET NX EX, so only one instance reports per agent per cooldown. The
   * counter is read-modify-write: concurrent denials on different instances
   * can undercount by a few, never overcount.
   */
  private async noteScopeDenied(agent: string, line: Record<string, unknown>): Promise<void> {
    const rule = this.opts.reports?.scopeDenied ?? { count: 3, windowSecs: 60 };
    if (!rule || !this.writer) return;
    const store = this.store!;
    const keep = Math.max(this.opts.reports?.evidenceLines ?? 10, rule.count);
    const key = `pentos:d:${this.serviceId}:${agent}`;
    const t = this.now();
    const prev = JSON.parse((await store.get(key)) ?? '{"lines":[]}') as { lines: Array<Record<string, unknown> & { at: number }> };
    const lines = [...prev.lines.filter((l) => t - l.at < rule.windowSecs * 1000), { ...line, at: t }].slice(-keep);
    await store.put(key, JSON.stringify({ lines }), rule.windowSecs + 60);
    if (lines.length < rule.count) return;
    const cooldown = this.opts.reports?.cooldownSecs ?? 600;
    if (!(await store.claimNonce(`pentos:dc:${this.serviceId}:${agent}`, cooldown))) return;
    await store.put(key, JSON.stringify({ lines: [] }), 1);
    const r = await this.report({
      agent,
      reason: 'scope_denied',
      evidence: {
        rule: `${rule.count} scope_denied in ${rule.windowSecs}s`,
        times: lines.map((l) => Math.floor(l.at / 1000)),
        lines: lines.map(({ at, ...rest }) => ({ ...rest, at: Math.floor(at / 1000) })),
        last: line,
      },
    });
    this.opts.reports?.onReport?.({ agent, reason: 'scope_denied', ...r });
  }

  // ------------------------------------------------------------ public reads

  /**
   * Unauthenticated routes every adapter serves before the guard:
   * GET /.well-known/pentos.json, GET /pentos/v1/proof/{epoch}/{did_hash} and,
   * unless publicHumanUsage is false, GET /pentos/v1/human/{did_hash}.
   */
  async publicRoute(method: string, url: string): Promise<PublicResponse | null> {
    if (method.toUpperCase() !== 'GET') return null;
    const path = url.split('?')[0] ?? '';
    const cache = (v: string) => ({ ...PUBLIC_HEADERS, 'cache-control': v });
    if (path === DISCOVERY_PATH) {
      await this.ready().catch(() => {});
      return { status: 200, body: this.discovery(), headers: cache('public, max-age=60') };
    }
    const m = PROOF_PATH.exec(path);
    if (m) {
      let p: UsageProof | null;
      try {
        p = await this.proof(Number(m[1]), m[2]!);
      } catch (err) {
        this.log.warn({ epoch: Number(m[1]), err: String((err as Error)?.message ?? err) }, 'pentos proof lookup failed');
        return { status: 503, body: { error: 'store_unavailable' }, headers: { ...cache('no-store'), 'retry-after': '5' } };
      }
      return p
        ? { status: 200, body: p, headers: cache('public, max-age=300') }
        : { status: 404, body: { error: 'no_proof' }, headers: cache('no-store') };
    }
    const h = this.opts.publicHumanUsage === false ? null : HUMAN_USAGE_PATH.exec(path);
    if (h) {
      const u = await this.humanUsage(h[1]!).catch(() => null);
      return u
        ? { status: 200, body: u, headers: cache('public, max-age=5') }
        : { status: 503, body: { error: 'store_unavailable' }, headers: cache('no-store') };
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

  // ------------------------------------------------------------ pipeline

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

  /** Attach the request id and log a rejection (never the signature, key or body). */
  private finish(out: GuardOutcome, rid: string, method: string, url: string, phase: 'preflight' | 'pipeline' = 'pipeline'): GuardOutcome {
    out.headers[REQUEST_ID_HEADER] = rid;
    if (out.kind === 'next') {
      out.ctx.requestId = rid;
      return out;
    }
    if (out.body) {
      const fields = {
        req_id: rid,
        code: out.body.error,
        status: out.status,
        method: method.toUpperCase(),
        path: url.split('?')[0],
        agent: out.body.agent,
        principal: out.body.principal,
        phase,
      };
      if (out.status >= 500) this.log.warn(fields, 'pentos request rejected');
      else this.log.info(fields, 'pentos request rejected');
    }
    return out;
  }

  /**
   * Cheap checks adapters run BEFORE reading the body: the four headers are
   * present and the timestamp is fresh. Returns the refusal, or null to go on.
   */
  preflight(req: Pick<GuardRequest, 'method' | 'url' | 'header'>): GuardOutcome | null {
    const rid = requestIdFrom(req.header(REQUEST_ID_HEADER));
    const out = this.checkHeaders(req, Math.floor(this.now() / 1000));
    return 'kind' in out ? this.finish(out, rid, req.method, req.url, 'preflight') : null;
  }

  private checkHeaders(
    req: Pick<GuardRequest, 'header'>,
    nowSecs: number,
  ): GuardOutcome | { agentHdr: string; nonce: string; sig: string; ts: number; agentShort: string } {
    const agentHdr = req.header(PENTOS_HEADERS.agent)?.trim().toLowerCase();
    const tsHdr = req.header(PENTOS_HEADERS.ts)?.trim();
    const nonce = req.header(PENTOS_HEADERS.nonce)?.trim().toLowerCase();
    const sig = req.header(PENTOS_HEADERS.sig)?.trim().toLowerCase();
    if (!agentHdr || !tsHdr || !nonce || !sig) return this.fail('missing_headers');
    const agentShort = agentHdr.slice(0, 16);
    const ts = /^\d{1,12}$/.test(tsHdr) ? Number(tsHdr) : NaN;
    if (!Number.isFinite(ts) || Math.abs(nowSecs - ts) > this.freshness) {
      return this.fail('stale_request', { agent: agentShort });
    }
    return { agentHdr, nonce, sig, ts, agentShort };
  }

  /** Run the pipeline (spec 11.1). Never throws for request problems. */
  async handle(req: GuardRequest): Promise<GuardOutcome> {
    const rid = requestIdFrom(req.header(REQUEST_ID_HEADER));
    const done = (o: GuardOutcome) => this.finish(o, rid, req.method, req.url);
    try {
      await this.ready();
    } catch (e) {
      this.log.error({ req_id: rid, err: (e as Error).message }, 'pentos guard not ready');
      return done(this.fail('registry_unavailable'));
    }
    if (this.policyState.state === 'mismatch') return done(this.fail('registry_unavailable'));
    try {
      return done(await this.pipeline(req, rid));
    } catch (e) {
      if (e instanceof RegistryUnavailableError) {
        this.log.warn({ req_id: rid, err: e.message }, 'registry unavailable, failing closed');
        return done(this.fail('registry_unavailable'));
      }
      throw e;
    }
  }

  /**
   * Tell the guard how the handler answered. A 5xx refunds the quota (and, if
   * the epoch's receipt has not been snapshotted yet, the usage) charged for
   * the request. withPentos and the Express and Fastify adapters call this;
   * callers of guardFetchRequest should call it with the handler's status.
   * Calling it more than once is harmless.
   */
  async settle(ctx: PentosContext, status: number): Promise<void> {
    const charge = this.charges.get(ctx);
    this.charges.delete(ctx);
    if (!charge || status < 500 || !this.store?.refund) return;
    const nowSecs = Math.floor(this.now() / 1000);
    // the receipt snapshot is taken receiptGrace after the epoch closes; leave usage alone near that point
    const usageOpen = nowSecs < (charge.epoch + 1) * this.epochSecs + this.receiptGrace / 2;
    const args: QuotaArgs = usageOpen ? charge.args : { ...charge.args, usageKey: undefined, usageField: undefined };
    try {
      await this.store.refund(args);
      this.log.info({ req_id: ctx.requestId, status, cost: ctx.cost, usage_refunded: usageOpen }, 'pentos quota refunded after a 5xx');
    } catch (e) {
      this.log.error({ req_id: ctx.requestId, err: (e as Error).message }, 'pentos refund failed');
    }
  }

  private async lookup(agent: string, budgetMs = this.registryBudget): Promise<CachedAgentView | null> {
    try {
      return await withTimeout(this.registry.agent(agent), Math.max(1, budgetMs), 'registry lookup');
    } catch (e) {
      throw e instanceof RegistryUnavailableError ? e : new RegistryUnavailableError(e);
    }
  }

  private async pipeline(req: GuardRequest, rid: string): Promise<GuardOutcome> {
    const store = this.store!;
    const method = req.method.toUpperCase();
    const nowSecs = Math.floor(this.now() / 1000);

    // 1-2. headers and freshness
    const h = this.checkHeaders(req, nowSecs);
    if ('kind' in h) return h;
    const { agentHdr, nonce, sig, ts, agentShort } = h;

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

    // 4. registry (fail closed when neither the websocket nor polling has worked for 30 s).
    // Looked up BEFORE the nonce is claimed: a key that is not registered gets
    // unknown_agent without writing a nonce, so random keys cannot fill the
    // replay cache. Replay protection is unchanged: nothing is charged or
    // served before the nonce claim below, and replaying an unknown agent's
    // request only gets unknown_agent again.
    // One budget covers both: re-checking the chain after an idle pause (a frozen
    // serverless instance has not polled) and the lookup itself.
    const registryDeadline = this.now() + this.registryBudget;
    if (this.watcher && !(await this.watcher.ensureHealthy(this.registryBudget))) {
      throw new RegistryUnavailableError('no websocket and polling failing');
    }
    const view = await this.lookup(agentHdr, registryDeadline - this.now());
    if (!view) return this.fail('unknown_agent', { agent: agentShort });

    // 5. replay
    if (!(await store.claimNonce(`pentos:n:${agentHdr}:${nonce}`, this.replayTtl))) {
      return this.fail('replayed', { agent: agentShort });
    }

    // 6. validity, plus local expiry checks: a cached view may be up to the TTL old
    const principal = view.did_hash.slice(0, 8);
    const who = { agent: agentShort, principal };
    // Hard refusals first, whatever require_bound says: a moved revocation epoch
    // (RevokeAll, or the DID detached from this owner), no DID, or a past
    // expiry. Only a lapsed attestation is the soft "unbound".
    let reason = view.valid ? null : (view.reason ?? 'revoked');
    if ((!reason || reason === 'unbound') && (!view.did_hash || view.epoch !== view.principal_epoch)) reason = 'epoch';
    if ((!reason || reason === 'unbound') && nowSecs >= view.expiry) reason = 'expired';
    if (!reason && view.attested_until !== undefined && nowSecs >= view.attested_until) reason = 'unbound';
    if (reason) {
      if (reason === 'unbound') {
        if (this.policy.require_bound) return this.fail('principal_unbound', who);
      } else {
        return this.fail(reason as GatewayErrorCode, who);
      }
    }

    const path = req.url.split('?')[0] || '/';
    // The policy is matched on this path, but the framework routes on its own
    // reading of it. Refuse anything two readers could disagree on, and a
    // fragment anywhere in the target (a client never sends one).
    if (req.url.includes('#') || !isCanonicalPath(path)) return this.fail('non_canonical_path', who);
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

    // 7. policy
    if (!route) return this.fail('route_not_in_policy', who);
    if (!view.scopes.includes(route.scope)) {
      void this.track(this.noteScopeDenied(agentHdr, { req_id: rid, method, path, route: route.key, scope: route.scope, ts }));
      return this.fail('scope_denied', who);
    }
    let reputation: number | null = null;
    if (this.policy.min_reputation > 0) {
      try {
        reputation = (await withTimeout(this.registry.reputation(view.owner), this.registryBudget, 'reputation lookup')).score;
      } catch (e) {
        throw e instanceof RegistryUnavailableError ? e : new RegistryUnavailableError(e);
      }
      if (reputation < this.policy.min_reputation) return this.fail('low_reputation', who);
    }

    // 8. quota and usage accounting, in one atomic step (receipts read the usage hash)
    const epoch = Math.floor(nowSecs / this.epochSecs);
    const args: QuotaArgs = {
      humanKey,
      agentKey,
      cost: route.cost,
      humanLimit,
      agentLimit,
      ttlSecs: Math.max(WINDOW_SECS[hw], WINDOW_SECS[aw]) + 60,
      usageKey: `pentos:u:${this.serviceId}:${epoch}`,
      usageField: view.did_hash,
      usageTtlSecs: this.usageTtl,
    };
    const q = await store.consume(args);
    if (!q.ok) {
      const code = q.which === 'agent' ? 'agent_quota_exhausted' : 'human_quota_exhausted';
      const hdrs = quotaHeaders(q.human);
      if (q.which === 'agent') {
        const aReset = aStart + WINDOW_SECS[aw];
        return this.fail(code, { ...who, remaining: 0, resets_at: aReset }, { ...hdrs, [PENTOS_HEADERS.resetsAt]: String(aReset) });
      }
      return this.fail(code, { ...who, remaining: 0, resets_at: resetsAt }, hdrs);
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
    if (route.cost > 0) this.charges.set(ctx, { args, epoch });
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

/** RFC 3986 pchar and '/', minus ';', with well-formed percent-escapes. */
const PATH_CHARS = /^(?:[A-Za-z0-9\-._~!$&'()*+,=:@/]|%[0-9A-Fa-f]{2})*$/;

/** Percent-escapes that routers decode: unreserved characters, '/' and '\\'. */
const ROUTER_DECODED = /%(?:2[dDeEfF]|3[0-9]|[46][1-9a-fA-F]|[57][0-9aA]|5[cCfF]|7[eE])/;

/**
 * True for an origin-form path that every router reads the same way: starts with
 * one '/', only RFC 3986 path characters (no '#', ';', backslash, space or
 * non-ASCII), no dot segments, and no percent-escape that a router would decode
 * into a different route (letters, digits, '-._~', '/', '\\').
 * Policy routes are also matched case-insensitively (see compileRoutes), so a
 * case-insensitive router (Express's default) cannot reach a stricter route
 * through a differently cased path.
 */
export function isCanonicalPath(path: string): boolean {
  if (!path.startsWith('/') || path.startsWith('//')) return false;
  // Only RFC 3986 path characters. This drops '#' (Express and Fastify route on
  // the part before it, while the guard would see it in the last segment), ';'
  // (Fastify's useSemicolonDelimiter), spaces, controls and non-ASCII. Every
  // '%' must start a full escape.
  if (!PATH_CHARS.test(path)) return false;
  if (path.includes('\\')) return false;
  if (ROUTER_DECODED.test(path)) return false;
  return !path.split('/').some((seg) => seg === '.' || seg === '..');
}
