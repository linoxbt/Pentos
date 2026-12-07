import type { AgentView, ReputationView, ServiceView } from '@pentos/shared';

/** Read-only view of the Pentos contract that the gateway needs. */
export interface ChainReader {
  /** null when the agent was never registered */
  agent(pubkeyHex: string): Promise<AgentView | null>;
  reputation(owner: string): Promise<ReputationView>;
  service(serviceId: string): Promise<ServiceView | null>;
  /** contract config (epoch_secs is checked against the receipt epoch at boot) */
  config?(): Promise<{ epoch_secs: number; admin: string }>;
}

export class RegistryUnavailableError extends Error {
  constructor(cause: unknown) {
    super(`registry unavailable: ${(cause as Error)?.message ?? cause}`);
    this.name = 'RegistryUnavailableError';
  }
}

const NOT_FOUND = /agent not found|not found: agent|AgentNotFound/i;

/** ChainReader over CosmJS (spec 11.5: Agent query on cache miss). */
export class CosmWasmChainReader implements ChainReader {
  private client?: Promise<{ queryContractSmart(addr: string, msg: unknown): Promise<unknown> }>;

  constructor(
    private readonly rpc: string,
    private readonly contract: string,
  ) {
    if (!rpc || !contract) throw new Error('CosmWasmChainReader needs rpc and contract');
  }

  private q<T>(msg: unknown): Promise<T> {
    if (!this.client) {
      this.client = import('@cosmjs/cosmwasm-stargate').then((m) => m.CosmWasmClient.connect(this.rpc));
      this.client.catch(() => (this.client = undefined));
    }
    return this.client.then((c) => c.queryContractSmart(this.contract, msg) as Promise<T>);
  }

  async agent(pubkeyHex: string): Promise<AgentView | null> {
    try {
      return await this.q<AgentView>({ agent: { agent_pubkey: pubkeyHex } });
    } catch (e) {
      if (NOT_FOUND.test(String((e as Error).message))) return null;
      throw e;
    }
  }

  reputation(owner: string): Promise<ReputationView> {
    return this.q<ReputationView>({ reputation: { owner } });
  }

  service(serviceId: string): Promise<ServiceView | null> {
    return this.q<ServiceView | null>({ service: { service_id: serviceId } });
  }

  config(): Promise<{ epoch_secs: number; admin: string }> {
    return this.q({ config: {} });
  }
}

interface Entry<T> {
  value: T;
  at: number;
}

export interface RegistryCacheOptions {
  /** cache lifetime, default 30 s (spec 11.5) */
  ttlMs?: number;
  /**
   * When the chain cannot be read, keep serving a cached entry for this much
   * longer, then fail closed (spec 11.5: 30 s). Evicted entries are never served.
   */
  staleGraceMs?: number;
  now?: () => number;
}

/**
 * Agent and reputation cache. Misses go to the chain; concurrent misses for the
 * same key share one query. Phase 4 adds the websocket subscription that calls
 * evictAgent/evictOwner on revoke, update and bind events.
 */
export class RegistryCache {
  private readonly agents = new Map<string, Entry<AgentView | null>>();
  private readonly reps = new Map<string, Entry<ReputationView>>();
  private readonly inflight = new Map<string, Promise<unknown>>();
  private readonly ttl: number;
  private readonly grace: number;
  private readonly now: () => number;
  /** agent pubkey -> last time it made a request (for the Phase 4 polling fallback) */
  readonly active = new Map<string, number>();

  constructor(
    readonly reader: ChainReader,
    opts: RegistryCacheOptions = {},
  ) {
    this.ttl = opts.ttlMs ?? 30_000;
    this.grace = opts.staleGraceMs ?? 30_000;
    this.now = opts.now ?? Date.now;
  }

  private async cached<T>(kind: string, map: Map<string, Entry<T>>, key: string, load: () => Promise<T>): Promise<T> {
    const hit = map.get(key);
    const t = this.now();
    if (hit && t - hit.at < this.ttl) return hit.value;
    const flightKey = `${kind}:${key}`;
    let p = this.inflight.get(flightKey) as Promise<T> | undefined;
    if (!p) {
      p = load().then(
        (value) => {
          map.set(key, { value, at: this.now() });
          return value;
        },
      );
      p.finally(() => this.inflight.delete(flightKey)).catch(() => {});
      this.inflight.set(flightKey, p);
    }
    try {
      return await p;
    } catch (e) {
      if (hit && t - hit.at < this.ttl + this.grace) return hit.value;
      throw new RegistryUnavailableError(e);
    }
  }

  agent(pubkeyHex: string): Promise<AgentView | null> {
    const pk = pubkeyHex.toLowerCase();
    this.active.set(pk, this.now());
    return this.cached('a', this.agents, pk, () => this.reader.agent(pk));
  }

  reputation(owner: string): Promise<ReputationView> {
    return this.cached('r', this.reps, owner, () => this.reader.reputation(owner));
  }

  /** Store a freshly read view (polling fallback). */
  put(pubkeyHex: string, view: AgentView | null): void {
    this.agents.set(pubkeyHex.toLowerCase(), { value: view, at: this.now() });
  }

  /** Agents that made a request within the last `windowMs`. */
  activeSince(windowMs: number): string[] {
    const cutoff = this.now() - windowMs;
    const out: string[] = [];
    for (const [pk, t] of this.active) {
      if (t >= cutoff) out.push(pk);
      else this.active.delete(pk);
    }
    return out;
  }

  evictAgent(pubkeyHex: string): void {
    this.agents.delete(pubkeyHex.toLowerCase());
  }

  /** Drop every cached agent of this owner, and the owner's reputation. */
  evictOwner(owner: string): void {
    for (const [pk, e] of this.agents) if (e.value?.owner === owner) this.agents.delete(pk);
    this.reps.delete(owner);
  }

  clearReputations(): void {
    this.reps.clear();
  }

  clear(): void {
    this.agents.clear();
    this.reps.clear();
  }
}
