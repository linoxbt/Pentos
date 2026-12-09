import type { AgentView, PrincipalView, ReceiptView, ReputationView, ServiceView } from '@pentos/shared';

/** Read-only view of the Pentos contract that the gateway needs. */
export interface ChainReader {
  /** null when the agent was never registered */
  agent(pubkeyHex: string): Promise<AgentView | null>;
  reputation(owner: string): Promise<ReputationView>;
  service(serviceId: string): Promise<ServiceView | null>;
  /** contract config (epoch_secs is checked against the receipt epoch at boot) */
  config?(): Promise<{ epoch_secs: number; admin: string }>;
  /**
   * Optional: the principal behind an agent, so the gateway can check
   * attested_until locally between cache refreshes. null when not bound.
   */
  principal?(owner: string): Promise<PrincipalView | null>;
  /** Optional: a posted receipt, so a ReceiptExists answer can be compared with local leaves. */
  receipt?(serviceId: string, epoch: number): Promise<ReceiptView | null>;
}

export class RegistryUnavailableError extends Error {
  constructor(cause: unknown) {
    super(`registry unavailable: ${(cause as Error)?.message ?? cause}`);
    this.name = 'RegistryUnavailableError';
  }
}

export class TimeoutError extends Error {
  constructor(what: string, ms: number) {
    super(`${what} timed out after ${ms} ms`);
    this.name = 'TimeoutError';
  }
}

/** Reject after `ms` (the underlying work is not cancelled, only abandoned). */
export async function withTimeout<T>(p: Promise<T>, ms: number, what = 'chain query'): Promise<T> {
  if (!(ms > 0) || !Number.isFinite(ms)) return p;
  let t: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([p, new Promise<T>((_, rej) => (t = setTimeout(() => rej(new TimeoutError(what, ms)), ms)))]);
  } finally {
    clearTimeout(t);
  }
}

const NOT_FOUND = /agent not found|not found: agent|AgentNotFound/i;
const PRINCIPAL_NOT_FOUND = /NotBound|not found/i;

type QueryClient = { queryContractSmart(addr: string, msg: unknown): Promise<unknown> };

export interface CosmWasmChainReaderOptions {
  /** HTTP timeout for every RPC call, default 5000 ms (a stalled node must not hang requests) */
  timeoutMs?: number;
}

/** ChainReader over CosmJS (spec 11.5: Agent query on cache miss). */
export class CosmWasmChainReader implements ChainReader {
  private client?: Promise<QueryClient>;
  private readonly timeoutMs: number;

  constructor(
    private readonly rpc: string,
    private readonly contract: string,
    opts: CosmWasmChainReaderOptions = {},
  ) {
    if (!rpc || !contract) throw new Error('CosmWasmChainReader needs rpc and contract');
    this.timeoutMs = opts.timeoutMs ?? 5000;
  }

  /**
   * Same version detection as connectComet(), but over HttpClient(rpc, timeout)
   * so that every RPC request has an HTTP timeout.
   */
  private async connect(): Promise<QueryClient> {
    const [{ CosmWasmClient }, rpc] = await Promise.all([import('@cosmjs/cosmwasm-stargate'), import('@cosmjs/tendermint-rpc')]);
    const http = () => new rpc.HttpClient(this.rpc, this.timeoutMs);
    const tm37 = rpc.Tendermint37Client.create(http());
    const version = (await tm37.status()).nodeInfo.version;
    let comet: import('@cosmjs/tendermint-rpc').CometClient = tm37;
    if (version.startsWith('0.38.')) comet = rpc.Comet38Client.create(http());
    else if (version.startsWith('1.')) comet = rpc.Comet1Client.create(http());
    return CosmWasmClient.create(comet);
  }

  private q<T>(msg: unknown): Promise<T> {
    if (!this.client) {
      this.client = withTimeout(this.connect(), this.timeoutMs, 'rpc connect');
      this.client.catch(() => (this.client = undefined));
    }
    return withTimeout(
      this.client.then((c) => c.queryContractSmart(this.contract, msg) as Promise<T>),
      this.timeoutMs,
    );
  }

  async agent(pubkeyHex: string): Promise<AgentView | null> {
    try {
      return await this.q<AgentView>({ agent: { agent_pubkey: pubkeyHex } });
    } catch (e) {
      if (NOT_FOUND.test(String((e as Error).message))) return null;
      throw e;
    }
  }

  async principal(owner: string): Promise<PrincipalView | null> {
    try {
      return await this.q<PrincipalView>({ principal: { owner } });
    } catch (e) {
      if (!(e instanceof TimeoutError) && PRINCIPAL_NOT_FOUND.test(String((e as Error).message))) return null;
      throw e;
    }
  }

  reputation(owner: string): Promise<ReputationView> {
    return this.q<ReputationView>({ reputation: { owner } });
  }

  service(serviceId: string): Promise<ServiceView | null> {
    return this.q<ServiceView | null>({ service: { service_id: serviceId } });
  }

  receipt(serviceId: string, epoch: number): Promise<ReceiptView | null> {
    return this.q<ReceiptView | null>({ receipt: { service_id: serviceId, epoch } });
  }

  config(): Promise<{ epoch_secs: number; admin: string }> {
    return this.q({ config: {} });
  }
}

/** A tiny LRU over Map insertion order. */
export class Lru<V> {
  private readonly m = new Map<string, V>();
  constructor(readonly max: number) {}
  get(k: string): V | undefined {
    const v = this.m.get(k);
    if (v !== undefined) {
      this.m.delete(k);
      this.m.set(k, v);
    }
    return v;
  }
  peek(k: string): V | undefined {
    return this.m.get(k);
  }
  set(k: string, v: V): void {
    this.m.delete(k);
    this.m.set(k, v);
    while (this.m.size > this.max) this.m.delete(this.m.keys().next().value as string);
  }
  delete(k: string): boolean {
    return this.m.delete(k);
  }
  has(k: string): boolean {
    return this.m.has(k);
  }
  get size(): number {
    return this.m.size;
  }
  clear(): void {
    this.m.clear();
  }
  /** oldest first */
  entries(): IterableIterator<[string, V]> {
    return this.m.entries();
  }
}

/**
 * Counting semaphore for chain loads: at most `max` at once and at most
 * `maxQueue` waiting (more is refused at once), and a load that waited longer
 * than `queueTimeoutMs` is dropped without running: its caller has given up.
 */
class Limiter {
  private active = 0;
  private readonly waiting: Array<{ go: () => void; drop: () => void; at: number }> = [];
  constructor(
    private readonly max: number,
    private readonly maxQueue: number,
    private readonly queueTimeoutMs: number,
    private readonly now: () => number,
  ) {}
  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active >= this.max) {
      if (this.waiting.length >= this.maxQueue) throw new RegistryUnavailableError('chain reads saturated');
      await new Promise<void>((go, reject) =>
        this.waiting.push({ go, drop: () => reject(new RegistryUnavailableError('chain read waited too long')), at: this.now() }),
      );
    }
    this.active++;
    try {
      return await fn();
    } finally {
      this.active--;
      this.next();
    }
  }
  private next() {
    for (let w = this.waiting.shift(); w; w = this.waiting.shift()) {
      if (this.now() - w.at <= this.queueTimeoutMs) return w.go();
      w.drop();
    }
  }
}

interface Entry<T> {
  value: T;
  at: number;
}

/** An AgentView plus the principal's attested_until when the reader can supply it. */
export type CachedAgentView = AgentView & { attested_until?: number };

type Flight = { p: Promise<{ value: CachedAgentView | null; stale: boolean }>; gen: number };

export interface RegistryCacheOptions {
  /** positive cache lifetime, default 20 s */
  ttlMs?: number;
  /**
   * When the chain cannot be read, keep serving a cached entry for this much
   * longer, then fail closed. ttlMs + staleGraceMs defaults to 30 s (spec 5:
   * fail closed when the cache is older than 30 s). Evicted entries are never served.
   */
  staleGraceMs?: number;
  /** lifetime of an "agent not found" answer, default 10 s (register events also evict it) */
  negativeTtlMs?: number;
  /** most agents kept (LRU), default 10 000 */
  maxAgents?: number;
  /** most "not found" answers kept (LRU), default 1 000 */
  maxNegative?: number;
  /** most owners kept for reputation and principal entries, default 10 000 */
  maxOwners?: number;
  /** most agents tracked as recently active (only agents found on-chain), default 10 000 */
  maxActive?: number;
  /** per chain query timeout, default 5000 ms */
  loadTimeoutMs?: number;
  /** chain queries in flight at once, default 32 */
  maxConcurrentLoads?: number;
  /** chain queries waiting for a slot before more are refused, default 1000 */
  maxQueuedLoads?: number;
  /**
   * Keys never seen on-chain get their own, smaller lane (default 4 at once,
   * 64 waiting), so a flood of random keys cannot delay reloads of known agents.
   */
  maxConcurrentUnknownLoads?: number;
  maxQueuedUnknownLoads?: number;
  /** a queued load that waited longer than this is dropped, default 8 s */
  queueTimeoutMs?: number;
  now?: () => number;
}

/**
 * Agent, principal and reputation cache. Misses go to the chain; concurrent
 * misses for the same key share one query. The watcher calls evictAgent and
 * evictOwner on contract events.
 *
 * Revocation safety: every eviction bumps a generation for that agent or owner.
 * A chain read records the generation when it starts; if an eviction for its
 * key or owner happened meanwhile, its result is discarded (never cached or
 * served) and the read is repeated, so a load that started before a revoke
 * cannot put the pre-revoke view back. All maps are bounded LRUs.
 */
export class RegistryCache {
  private readonly agents: Lru<Entry<CachedAgentView>>;
  private readonly negative: Lru<Entry<null>>;
  private readonly reps: Lru<Entry<ReputationView>>;
  private readonly principals: Lru<Entry<PrincipalView | null>>;
  private readonly inflight = new Map<string, { p: Promise<unknown>; gen: number }>();
  private readonly limiter: Limiter;
  private readonly unknownLimiter: Limiter;
  /** keys that were found on-chain at least once: they load in the main lane */
  private readonly known: Lru<true>;
  private readonly ttl: number;
  private readonly grace: number;
  private readonly negTtl: number;
  private readonly loadTimeout: number;
  private readonly now: () => number;
  /** agent pubkey -> last time it made a request; only agents that exist on-chain */
  readonly active: Lru<number>;

  // generations (see class comment)
  private clock = 0;
  private floorGen = 0;
  private readonly agentGen = new Map<string, number>();
  private readonly ownerGen = new Map<string, number>();
  private readers = 0;
  private static readonly MAX_TOMBSTONES = 10_000;

  constructor(
    readonly reader: ChainReader,
    opts: RegistryCacheOptions = {},
  ) {
    this.ttl = opts.ttlMs ?? 20_000;
    this.grace = opts.staleGraceMs ?? 10_000;
    this.negTtl = opts.negativeTtlMs ?? 10_000;
    this.loadTimeout = opts.loadTimeoutMs ?? 5000;
    this.now = opts.now ?? Date.now;
    this.agents = new Lru(opts.maxAgents ?? 10_000);
    this.negative = new Lru(opts.maxNegative ?? 1_000);
    this.reps = new Lru(opts.maxOwners ?? 10_000);
    this.principals = new Lru(opts.maxOwners ?? 10_000);
    this.active = new Lru(opts.maxActive ?? 10_000);
    const queueTimeout = opts.queueTimeoutMs ?? 8000;
    this.limiter = new Limiter(opts.maxConcurrentLoads ?? 32, opts.maxQueuedLoads ?? 1000, queueTimeout, this.now);
    this.unknownLimiter = new Limiter(opts.maxConcurrentUnknownLoads ?? 4, opts.maxQueuedUnknownLoads ?? 64, queueTimeout, this.now);
    this.known = new Lru((opts.maxAgents ?? 10_000) * 2);
  }

  /** Sizes of the bounded maps (tests, monitoring). */
  stats() {
    return {
      agents: this.agents.size,
      negative: this.negative.size,
      reputations: this.reps.size,
      principals: this.principals.size,
      active: this.active.size,
      inflight: this.inflight.size,
      tombstones: this.agentGen.size + this.ownerGen.size,
    };
  }

  // ---------------------------------------------------------------- generations

  private beginRead(): number {
    this.readers++;
    return this.clock;
  }

  private endRead(): void {
    if (--this.readers === 0) {
      // no read started before the current tombstones is still running
      this.agentGen.clear();
      this.ownerGen.clear();
    }
  }

  /** True if an eviction for this agent or owner happened after `gen`. */
  private changedSince(gen: number, pk: string | undefined, owner: string | undefined): boolean {
    if (gen < this.floorGen) return true;
    if (pk !== undefined && (this.agentGen.get(pk) ?? -1) > gen) return true;
    return owner !== undefined && (this.ownerGen.get(owner) ?? -1) > gen;
  }

  private bump(map: Map<string, number>, key: string) {
    this.clock++;
    if (this.readers === 0) return; // nothing in flight can be stale
    map.set(key, this.clock);
    if (this.agentGen.size + this.ownerGen.size > RegistryCache.MAX_TOMBSTONES) {
      // too many to track one by one: every read in flight is stale now
      this.floorGen = this.clock;
      this.agentGen.clear();
      this.ownerGen.clear();
    }
  }

  private call<T>(fn: () => Promise<T>, lane: Limiter = this.limiter): Promise<T> {
    return lane.run(() => withTimeout(fn(), this.loadTimeout));
  }

  /** Agent plus, when the reader supports it, the principal's attested_until. */
  private async readAgent(pk: string): Promise<CachedAgentView | null> {
    const lane = this.known.has(pk) ? this.limiter : this.unknownLimiter;
    const v = await this.call(() => this.reader.agent(pk), lane);
    if (v) this.known.set(pk, true);
    if (!v || !this.reader.principal) return v;
    const p = await this.principalOf(v.owner);
    return p ? { ...v, attested_until: p.attested_until } : v;
  }

  private async principalOf(owner: string): Promise<PrincipalView | null> {
    const hit = this.principals.get(owner);
    if (hit && this.now() - hit.at < this.ttl) return hit.value;
    const gen = this.clock;
    const p = await this.call(() => this.reader.principal!(owner));
    if (!this.changedSince(gen, undefined, owner)) this.principals.set(owner, { value: p, at: this.now() });
    return p;
  }

  private store(pk: string, value: CachedAgentView | null) {
    const at = this.now();
    if (value) {
      this.known.set(pk, true);
      this.negative.delete(pk);
      this.agents.set(pk, { value, at });
    } else {
      this.agents.delete(pk);
      this.negative.set(pk, { value: null, at });
    }
  }

  // ---------------------------------------------------------------- agents

  async agent(pubkeyHex: string): Promise<CachedAgentView | null> {
    const pk = pubkeyHex.toLowerCase();
    const t = this.now();
    const hit = this.agents.get(pk);
    if (hit && t - hit.at < this.ttl) {
      this.active.set(pk, t);
      return hit.value;
    }
    const neg = this.negative.get(pk);
    if (!hit && neg && t - neg.at < this.negTtl) return null;

    let staleFlight: unknown;
    for (let attempt = 0; attempt < 3; attempt++) {
      let f = this.inflight.get(pk) as Flight | undefined;
      if (f && f === staleFlight) {
        this.inflight.delete(pk);
        f = undefined;
      }
      if (!f) {
        const gen = this.beginRead();
        // staleness is decided when the read lands, before endRead() can drop tombstones
        const p = this.readAgent(pk).then((value) => {
          const stale = this.changedSince(gen, pk, value?.owner);
          if (!stale) this.store(pk, value);
          return { value, stale };
        });
        f = { p, gen };
        this.inflight.set(pk, f);
        const mine = f;
        void p
          .finally(() => {
            if (this.inflight.get(pk) === mine) this.inflight.delete(pk);
            this.endRead();
          })
          .catch(() => {});
      }
      let r: { value: CachedAgentView | null; stale: boolean };
      try {
        r = await f.p;
      } catch (e) {
        // serve the old entry only if it is still cached (an eviction removes it) and within grace
        const still = this.agents.peek(pk);
        if (still && still === hit && t - still.at < this.ttl + this.grace) return still.value;
        throw new RegistryUnavailableError(e);
      }
      if (r.stale || this.changedSince(f.gen, pk, r.value?.owner)) {
        staleFlight = f; // a revoke raced this read: never serve it, read again
        continue;
      }
      if (r.value) this.active.set(pk, this.now());
      return r.value;
    }
    throw new RegistryUnavailableError('registry kept changing during the read');
  }

  /**
   * Re-read agents for the polling fallback: only keys that are still cached
   * (an evicted key is loaded fresh by its next request), at most `concurrency`
   * reads at once, and a read is dropped if an eviction raced it. Rejects if any
   * read failed, after the others finish.
   */
  async refreshAgents(pks: readonly string[], concurrency = 8): Promise<number> {
    const todo = pks.map((p) => p.toLowerCase()).filter((pk) => this.agents.has(pk) || this.negative.has(pk));
    let next = 0;
    let n = 0;
    let failed: unknown;
    const worker = async () => {
      while (next < todo.length) {
        const pk = todo[next++]!;
        const gen = this.beginRead();
        try {
          const v = await this.readAgent(pk);
          if (!this.changedSince(gen, pk, v?.owner) && (this.agents.has(pk) || this.negative.has(pk))) {
            this.store(pk, v);
            n++;
          }
        } catch (e) {
          failed ??= e;
        } finally {
          this.endRead();
        }
      }
    };
    await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, todo.length)) }, worker));
    if (failed) throw failed;
    return n;
  }

  reputation(owner: string): Promise<ReputationView> {
    return this.cachedRep(owner);
  }

  private async cachedRep(owner: string): Promise<ReputationView> {
    const hit = this.reps.get(owner);
    const t = this.now();
    if (hit && t - hit.at < this.ttl) return hit.value;
    const key = `r:${owner}`;
    let f = this.inflight.get(key) as { p: Promise<ReputationView>; gen: number } | undefined;
    if (!f) {
      const gen = this.beginRead();
      const p = this.call(() => this.reader.reputation(owner)).then((value) => {
        if (!this.changedSince(gen, undefined, owner)) this.reps.set(owner, { value, at: this.now() });
        return value;
      });
      f = { p, gen };
      this.inflight.set(key, f);
      const mine = f;
      void p
        .finally(() => {
          if (this.inflight.get(key) === mine) this.inflight.delete(key);
          this.endRead();
        })
        .catch(() => {});
    }
    try {
      return await f.p;
    } catch (e) {
      const still = this.reps.peek(owner);
      if (still && still === hit && t - still.at < this.ttl + this.grace) return still.value;
      throw new RegistryUnavailableError(e);
    }
  }

  /** Store a freshly read view (tests, custom pollers). Prefer refreshAgents(). */
  put(pubkeyHex: string, view: AgentView | null): void {
    this.store(pubkeyHex.toLowerCase(), view);
  }

  /** Agents found on-chain that made a request within `windowMs`, most recent first, at most `limit`. */
  activeSince(windowMs: number, limit = Infinity): string[] {
    const cutoff = this.now() - windowMs;
    const out: string[] = [];
    const old: string[] = [];
    for (const [pk, t] of this.active.entries()) (t >= cutoff ? out : old).push(pk);
    for (const pk of old) this.active.delete(pk);
    out.reverse(); // LRU order is oldest first
    return out.slice(0, limit);
  }

  /**
   * The chain says this key exists (a wasm-agent_register event): its first
   * lookup takes the main lane, not the small lane shared with unknown keys, so
   * a flood of random keys cannot starve a newly registered agent.
   */
  markKnown(pubkeyHex: string): void {
    this.known.set(pubkeyHex.toLowerCase(), true);
  }

  evictAgent(pubkeyHex: string): void {
    const pk = pubkeyHex.toLowerCase();
    this.agents.delete(pk);
    this.negative.delete(pk);
    this.inflight.delete(pk); // later callers start a fresh read
    this.bump(this.agentGen, pk);
  }

  /** Drop every cached agent of this owner, and the owner's reputation and principal. */
  evictOwner(owner: string): void {
    const doomed: string[] = [];
    for (const [pk, e] of this.agents.entries()) if (e.value.owner === owner) doomed.push(pk);
    for (const pk of doomed) {
      this.agents.delete(pk);
      this.inflight.delete(pk);
    }
    this.reps.delete(owner);
    this.principals.delete(owner);
    this.inflight.delete(`r:${owner}`);
    this.bump(this.ownerGen, owner);
  }

  clearReputations(): void {
    this.reps.clear();
  }

  clear(): void {
    this.agents.clear();
    this.negative.clear();
    this.reps.clear();
    this.principals.clear();
    this.clock++;
    this.floorGen = this.clock;
  }
}
