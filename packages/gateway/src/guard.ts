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

export const QUOTA_PROBE_PATH = '/pentos/v1/quota';
export const DISCOVERY_PATH = '/.well-known/pentos.json';
export const ERROR_HEADER = 'X-Pentos-Error';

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
  receipts?: { epochSecs: number };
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
    })();
    return this.booted;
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

    // 5. registry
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
    if (!view.scopes.includes(route.scope)) return this.fail('scope_denied', who);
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
