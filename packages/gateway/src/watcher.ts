import { withTimeout, type RegistryCache } from './registry';
import { NativeCometClient } from './comet-ws';

export interface ChainEvent {
  type: string;
  attributes: ReadonlyArray<{ key: string; value: string }>;
}

export interface EventHandlers {
  onEvents(events: readonly ChainEvent[]): void;
  onUp(): void;
  onDown(reason: string): void;
}

/** A stream of contract tx events. CometEventSource is the real one. */
export interface EventSource {
  start(h: EventHandlers): void;
  stop(): void;
}

export interface EventHooks {
  /** wasm-policy_update for any service: the guard re-checks its own policy hash */
  onPolicyUpdate?(serviceId: string, policyHash: string | undefined): void;
}

const attr = (e: ChainEvent, k: string) => e.attributes.find((a) => a.key === k)?.value;

/**
 * Turn wasm events into cache evictions (spec 11.5). Only events emitted by
 * `contract` count (a tx can touch several contracts).
 */
export function applyEvents(cache: RegistryCache, contract: string, events: readonly ChainEvent[], hooks: EventHooks = {}): number {
  let n = 0;
  for (const e of events) {
    if (!e.type.startsWith('wasm-') || attr(e, '_contract_address') !== contract) continue;
    switch (e.type) {
      // detach: the DID moved to a new owner; unbind: the admin removed it. Either way
      // the old owner's agents are invalid.
      case 'wasm-revoke_all':
      case 'wasm-principal_bind':
      case 'wasm-principal_refresh':
      case 'wasm-principal_detach':
      case 'wasm-principal_unbind': {
        const owner = attr(e, 'owner');
        if (owner) {
          cache.evictOwner(owner);
          n++;
        }
        break;
      }
      case 'wasm-agent_revoke':
      case 'wasm-agent_update':
      case 'wasm-agent_register': {
        // register: drop a cached "unknown agent" so a new key works at once
        const agent = attr(e, 'agent');
        if (agent) {
          cache.evictAgent(agent);
          if (e.type === 'wasm-agent_register') cache.markKnown(agent);
          n++;
        }
        break;
      }
      case 'wasm-report': {
        const owner = attr(e, 'owner');
        if (owner) {
          cache.evictOwner(owner);
          n++;
        } // reputation may have changed
        break;
      }
      case 'wasm-policy_update': {
        const sid = attr(e, 'service_id');
        if (sid) {
          hooks.onPolicyUpdate?.(sid, attr(e, 'policy_hash'));
          n++;
        }
        break;
      }
    }
  }
  return n;
}

export interface CometEventSourceOptions {
  reconnectMs?: number;
  /**
   * Liveness check over the websocket; a silent drop is noticed within
   * pingMs + pingTimeoutMs (default 2 s + 2 s), and the watcher then polls at
   * once, which keeps revocation under the 5 s of spec FR-12.
   */
  pingMs?: number;
  pingTimeoutMs?: number;
  /**
   * Time allowed for the first status call after connecting, default 8 s. Longer
   * than the ping timeout: it covers the TLS handshake and, on a serverless cold
   * start, loading the client library, which together can exceed 2 s.
   */
  connectTimeoutMs?: number;
  /** use the CosmJS (`ws` package) socket even where a platform WebSocket exists */
  forceCosmjs?: boolean;
  /** told about failed connects (first failure, then every 30th) */
  log?: { warn(o: object, m?: string): void };
}

type CometLike = { disconnect(): void; status(): Promise<unknown> };

/**
 * CometBFT websocket subscription:
 *   tm.event='Tx' AND execute._contract_address='<pentos>'
 * Reconnects every `reconnectMs` while down.
 */
export class CometEventSource implements EventSource {
  private client?: CometLike;
  private h?: EventHandlers;
  private up = false;
  private stopped = false;
  private ping?: ReturnType<typeof setInterval>;
  private retry?: ReturnType<typeof setTimeout>;
  private readonly o: Required<Omit<CometEventSourceOptions, 'log'>> & Pick<CometEventSourceOptions, 'log'>;
  private failures = 0;
  /** bumped by stop() and every connect(), so a connect that loses the race cleans up after itself */
  private session = 0;

  constructor(
    private readonly wsUrl: string,
    private readonly contract: string,
    opts: CometEventSourceOptions = {},
  ) {
    this.o = { reconnectMs: 2000, pingMs: 2000, pingTimeoutMs: 2000, connectTimeoutMs: 8000, forceCosmjs: false, ...opts };
  }

  get query() {
    return `tm.event='Tx' AND execute._contract_address='${this.contract}'`;
  }

  start(h: EventHandlers): void {
    this.h = h;
    this.stopped = false;
    void this.connect();
  }

  /** Both clients append "/websocket" themselves, so accept either form of PENTOS_WS. */
  get baseUrl() {
    return this.wsUrl.replace(/\/websocket\/?$/, '').replace(/\/$/, '');
  }

  private down(reason: string) {
    if (this.stopped) return;
    clearInterval(this.ping);
    if (!this.up && this.failures++ % 30 === 0) this.o.log?.warn({ reason, url: this.baseUrl }, 'pentos registry: websocket connect failed');
    try {
      this.client?.disconnect();
    } catch {
      /* already closed */
    }
    this.client = undefined;
    if (this.up) {
      this.up = false;
      this.h?.onDown(reason);
    }
    if (!this.stopped && !this.retry) {
      this.retry = setTimeout(() => {
        this.retry = undefined;
        void this.connect();
      }, this.o.reconnectMs);
    }
  }

  private withTimeout<T>(p: Promise<T>): Promise<T> {
    return withTimeout(p, this.o.pingTimeoutMs, 'ping');
  }

  /** Overridable for tests: build the websocket client and subscription. */
  protected async open(onError: (reason: string) => void, onEvents: (evs: readonly ChainEvent[]) => void): Promise<CometLike> {
    // Prefer the platform WebSocket (Node 22+): CosmJS's `ws`-based socket timed out against the
    // ME Hub endpoint from hosted servers while a plain WebSocket connected in about a second.
    if (typeof (globalThis as { WebSocket?: unknown }).WebSocket === 'function' && !this.o.forceCosmjs) {
      return new NativeCometClient(this.baseUrl, this.query, onEvents, onError);
    }
    const { Tendermint37Client, WebsocketClient } = await import('@cosmjs/tendermint-rpc');
    const ws = new WebsocketClient(this.baseUrl, (err: unknown) => onError(`ws error: ${(err as Error)?.message ?? err}`));
    const client = Tendermint37Client.create(ws);
    const stream = client.subscribeTx(this.query);
    stream.addListener({
      next: (ev) => {
        if (ev.result.code === 0) onEvents(ev.result.events as readonly ChainEvent[]);
      },
      error: (err: unknown) => onError(`subscription error: ${(err as Error)?.message ?? err}`),
      complete: () => onError('subscription closed'),
    });
    return client;
  }

  private async connect() {
    if (this.stopped) return;
    const session = ++this.session;
    const lost = () => this.stopped || session !== this.session;
    let client: CometLike | undefined;
    try {
      client = await this.open(
        (reason) => {
          if (!lost()) this.down(reason);
        },
        (evs) => {
          if (!lost()) this.h?.onEvents(evs);
        },
      );
      if (lost()) throw new Error('stopped');
      this.client = client;
      await withTimeout(client.status(), this.o.connectTimeoutMs, 'connect');
      if (lost() || this.client !== client) throw new Error('stopped');
      this.up = true;
      this.failures = 0;
      this.h?.onUp();
      this.ping = setInterval(() => {
        this.withTimeout(client!.status()).catch((e: Error) => {
          if (!lost()) this.down(e.message);
        });
      }, this.o.pingMs);
    } catch (e) {
      if (lost()) {
        // stop() (or a newer connect) won the race: never leak this socket
        try {
          client?.disconnect();
        } catch {
          /* ignore */
        }
        return;
      }
      this.down(`connect failed: ${(e as Error).message}`);
    }
  }

  stop(): void {
    this.stopped = true;
    this.session++;
    this.up = false;
    clearTimeout(this.retry);
    this.retry = undefined;
    clearInterval(this.ping);
    try {
      this.client?.disconnect();
    } catch {
      /* ignore */
    }
    this.client = undefined;
  }
}

export interface WatcherOptions {
  contract: string;
  /** poll interval while the websocket is down (spec 11.5: 2 s) */
  pollMs?: number;
  /** poll agents that made a request this recently (spec: 60 s) */
  activeWindowMs?: number;
  /** fail closed after this long with neither websocket nor polling (spec: 30 s) */
  failClosedMs?: number;
  /**
   * at most this many agents re-read per poll, most recently active first (default 500);
   * active agents past it are evicted instead, so their next request reads the chain
   */
  maxPollAgents?: number;
  /** concurrent chain reads per poll (default 8) */
  pollConcurrency?: number;
  /** budget for the reachability probe when nothing needs refreshing (default 5 s) */
  probeTimeoutMs?: number;
  /** wasm-policy_update events */
  onPolicyUpdate?: EventHooks['onPolicyUpdate'];
  /** extra check run by every poll (the guard re-checks its policy hash); a throw fails the poll */
  onPoll?: () => Promise<void>;
  now?: () => number;
  log?: { info(o: object, m?: string): void; warn(o: object, m?: string): void };
}

/**
 * Keeps the registry cache honest (spec 11.5): websocket events evict entries;
 * while the websocket is down, active agents are re-read every 2 s; if neither
 * has worked for 30 s, healthy() turns false and the guard answers 503.
 */
export class RegistryWatcher {
  private wsUp = false;
  private lastHealthy: number;
  private poller?: ReturnType<typeof setInterval>;
  private running?: Promise<boolean>;
  private rerun?: Promise<boolean>;
  private lastError?: string;
  private readonly o: Required<Omit<WatcherOptions, 'log' | 'onPolicyUpdate' | 'onPoll'>> & Pick<WatcherOptions, 'log' | 'onPolicyUpdate' | 'onPoll'>;
  evictions = 0;

  constructor(
    private readonly cache: RegistryCache,
    private readonly source: EventSource,
    opts: WatcherOptions,
  ) {
    this.o = {
      pollMs: 2000,
      activeWindowMs: 60_000,
      failClosedMs: 30_000,
      maxPollAgents: 500,
      pollConcurrency: 8,
      probeTimeoutMs: 5000,
      now: Date.now,
      ...opts,
    };
    this.lastHealthy = this.o.now();
  }

  start(): void {
    this.lastHealthy = this.o.now();
    this.startPolling(); // until the websocket is confirmed up
    this.source.start({
      onEvents: (evs) => {
        this.evictions += applyEvents(this.cache, this.o.contract, evs, { onPolicyUpdate: this.o.onPolicyUpdate });
      },
      onUp: () => {
        this.wsUp = true;
        this.lastHealthy = this.o.now();
        this.stopPolling();
        void this.poll(); // catch anything missed while down (queued if a poll is running)
        this.o.log?.info({}, 'pentos registry: websocket subscribed');
      },
      onDown: (reason) => {
        this.wsUp = false;
        this.lastHealthy = this.o.now();
        this.o.log?.warn({ reason }, 'pentos registry: websocket down, polling every 2 s');
        this.startPolling();
        void this.poll(); // at once, not one interval later
      },
    });
  }

  stop(): void {
    this.source.stop();
    this.stopPolling();
  }

  get websocketUp(): boolean {
    return this.wsUp;
  }

  healthy(): boolean {
    return this.wsUp || this.o.now() - this.lastHealthy < this.o.failClosedMs;
  }

  /**
   * healthy(), and if not, one poll right now (bounded by budgetMs) to find out
   * whether the chain is reachable again. A serverless instance is frozen between
   * requests, so neither the websocket nor the 2 s poller runs while it is idle;
   * without this, the first requests after a pause would be refused although the
   * chain is fine. Still fails closed: if the poll fails, the answer is false.
   */
  async ensureHealthy(budgetMs: number): Promise<boolean> {
    if (this.healthy()) return true;
    try {
      await withTimeout(this.poll(), Math.max(1, budgetMs), 'registry recovery');
    } catch {
      /* timed out: still unhealthy */
    }
    return this.healthy();
  }

  status() {
    return {
      websocket: this.wsUp,
      healthy: this.healthy(),
      polling: !!this.poller,
      lastHealthyAgoMs: this.o.now() - this.lastHealthy,
      lastError: this.lastError,
      evictions: this.evictions,
    };
  }

  private startPolling() {
    if (this.poller) return;
    this.poller = setInterval(() => void this.poll(), this.o.pollMs);
  }

  private stopPolling() {
    clearInterval(this.poller);
    this.poller = undefined;
  }

  /**
   * Re-read recently active agents. If a poll is already running, one more is
   * queued to run right after it (so a reconnect catch-up is never skipped).
   * Every chain read has a timeout, so a stalled node cannot wedge polling.
   */
  poll(): Promise<boolean> {
    if (this.running) {
      this.rerun ??= this.running.then(() => {
        this.rerun = undefined;
        return this.poll();
      });
      return this.rerun;
    }
    const run = this.pollOnce().finally(() => {
      if (this.running === run) this.running = undefined;
    });
    this.running = run;
    return run;
  }

  private async pollOnce(): Promise<boolean> {
    try {
      const all = this.cache.activeSince(this.o.activeWindowMs);
      const active = all.slice(0, this.o.maxPollAgents);
      // Past the poll budget, nothing would re-check these within the cache TTL:
      // drop them so their next request reads the chain (fail closed, not stale).
      for (const pk of all.slice(this.o.maxPollAgents)) this.cache.evictAgent(pk);
      const reader = this.cache.reader;
      const refreshed = active.length ? await this.cache.refreshAgents(active, this.o.pollConcurrency) : 0;
      if (refreshed === 0) {
        // nothing (still cached) to refresh; still prove the chain is reachable
        const probe = reader.config ? reader.config() : reader.agent('02' + '00'.repeat(32));
        await withTimeout(probe as Promise<unknown>, this.o.probeTimeoutMs, 'registry probe');
      }
      await this.o.onPoll?.();
      this.cache.clearReputations();
      this.lastHealthy = this.o.now();
      this.lastError = undefined;
      return true;
    } catch (e) {
      this.lastError = (e as Error)?.message ?? String(e);
      return false;
    }
  }
}
