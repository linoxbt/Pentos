import type { RegistryCache } from './registry';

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

const attr = (e: ChainEvent, k: string) => e.attributes.find((a) => a.key === k)?.value;

/**
 * Turn wasm events into cache evictions (spec 11.5). Only events emitted by
 * `contract` count (a tx can touch several contracts).
 */
export function applyEvents(cache: RegistryCache, contract: string, events: readonly ChainEvent[]): number {
  let n = 0;
  for (const e of events) {
    if (!e.type.startsWith('wasm-') || attr(e, '_contract_address') !== contract) continue;
    switch (e.type) {
      case 'wasm-revoke_all':
      case 'wasm-principal_bind':
      case 'wasm-principal_refresh': {
        const owner = attr(e, 'owner');
        if (owner) cache.evictOwner(owner), n++;
        break;
      }
      case 'wasm-agent_revoke':
      case 'wasm-agent_update':
      case 'wasm-agent_register': {
        // register: drop a cached "unknown agent" so a new key works at once
        const agent = attr(e, 'agent');
        if (agent) cache.evictAgent(agent), n++;
        break;
      }
      case 'wasm-report': {
        const owner = attr(e, 'owner');
        if (owner) cache.evictOwner(owner), n++; // reputation may have changed
        break;
      }
    }
  }
  return n;
}

export interface CometEventSourceOptions {
  reconnectMs?: number;
  /** liveness check over the websocket; a silent drop is noticed within pingMs + pingTimeoutMs */
  pingMs?: number;
  pingTimeoutMs?: number;
  /** told about failed connects (first failure, then every 30th) */
  log?: { warn(o: object, m?: string): void };
}

/**
 * CometBFT websocket subscription:
 *   tm.event='Tx' AND execute._contract_address='<pentos>'
 * Reconnects every `reconnectMs` while down.
 */
export class CometEventSource implements EventSource {
  private client?: { disconnect(): void; status(): Promise<unknown> };
  private h?: EventHandlers;
  private up = false;
  private stopped = false;
  private ping?: ReturnType<typeof setInterval>;
  private retry?: ReturnType<typeof setTimeout>;
  private readonly o: Required<Omit<CometEventSourceOptions, 'log'>> & Pick<CometEventSourceOptions, 'log'>;
  private failures = 0;

  constructor(
    private readonly wsUrl: string,
    private readonly contract: string,
    opts: CometEventSourceOptions = {},
  ) {
    this.o = { reconnectMs: 2000, pingMs: 5000, pingTimeoutMs: 3000, ...opts };
  }

  get query() {
    return `tm.event='Tx' AND execute._contract_address='${this.contract}'`;
  }

  start(h: EventHandlers): void {
    this.h = h;
    this.stopped = false;
    void this.connect();
  }

  /** CosmJS WebsocketClient appends "/websocket" itself, so accept either form of PENTOS_WS. */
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

  private async withTimeout<T>(p: Promise<T>): Promise<T> {
    let t: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        p,
        new Promise<T>((_, rej) => (t = setTimeout(() => rej(new Error('ping timeout')), this.o.pingTimeoutMs))),
      ]);
    } finally {
      clearTimeout(t);
    }
  }

  private async connect() {
    if (this.stopped) return;
    try {
      const { Tendermint37Client, WebsocketClient } = await import('@cosmjs/tendermint-rpc');
      const ws = new WebsocketClient(this.baseUrl, (err: unknown) => this.down(`ws error: ${(err as Error)?.message ?? err}`));
      const client = Tendermint37Client.create(ws);
      this.client = client;
      const stream = client.subscribeTx(this.query);
      stream.addListener({
        next: (ev) => {
          if (ev.result.code === 0) this.h?.onEvents(ev.result.events as readonly ChainEvent[]);
        },
        error: (err: unknown) => this.down(`subscription error: ${(err as Error)?.message ?? err}`),
        complete: () => this.down('subscription closed'),
      });
      await this.withTimeout(client.status());
      if (this.stopped || this.client !== client) return;
      this.up = true;
      this.failures = 0;
      this.h?.onUp();
      this.ping = setInterval(() => {
        this.withTimeout(client.status()).catch((e: Error) => this.down(e.message));
      }, this.o.pingMs);
    } catch (e) {
      this.down(`connect failed: ${(e as Error).message}`);
    }
  }

  stop(): void {
    this.stopped = true;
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
    this.up = false;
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
  private polling = false;
  private readonly o: Required<Omit<WatcherOptions, 'log'>> & Pick<WatcherOptions, 'log'>;
  evictions = 0;

  constructor(
    private readonly cache: RegistryCache,
    private readonly source: EventSource,
    opts: WatcherOptions,
  ) {
    this.o = { pollMs: 2000, activeWindowMs: 60_000, failClosedMs: 30_000, now: Date.now, ...opts };
    this.lastHealthy = this.o.now();
  }

  start(): void {
    this.lastHealthy = this.o.now();
    this.startPolling(); // until the websocket is confirmed up
    this.source.start({
      onEvents: (evs) => {
        this.evictions += applyEvents(this.cache, this.o.contract, evs);
      },
      onUp: () => {
        this.wsUp = true;
        this.lastHealthy = this.o.now();
        this.stopPolling();
        void this.poll(); // catch anything missed while down
        this.o.log?.info({}, 'pentos registry: websocket subscribed');
      },
      onDown: (reason) => {
        this.wsUp = false;
        this.lastHealthy = this.o.now();
        this.o.log?.warn({ reason }, 'pentos registry: websocket down, polling every 2 s');
        this.startPolling();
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

  private startPolling() {
    if (this.poller) return;
    this.poller = setInterval(() => void this.poll(), this.o.pollMs);
  }

  private stopPolling() {
    clearInterval(this.poller);
    this.poller = undefined;
  }

  /** Re-read every recently active agent. Exposed for tests. */
  async poll(): Promise<boolean> {
    if (this.polling) return false;
    this.polling = true;
    try {
      const active = this.cache.activeSince(this.o.activeWindowMs);
      const reader = this.cache.reader;
      if (active.length === 0) {
        // nothing to refresh; still prove the chain is reachable
        if (reader.config) await reader.config();
        else await reader.agent('02' + '00'.repeat(32));
      }
      const views = await Promise.all(active.map((pk) => reader.agent(pk)));
      active.forEach((pk, i) => this.cache.put(pk, views[i]!));
      this.cache.clearReputations();
      this.lastHealthy = this.o.now();
      return true;
    } catch {
      return false;
    } finally {
      this.polling = false;
    }
  }
}
