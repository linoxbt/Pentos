import type { ChainEvent } from './watcher';

/** The subset of the WHATWG WebSocket the client needs (Node 22's global WebSocket, or a test fake). */
export interface WebSocketLike {
  readonly readyState: number;
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  onclose: ((ev: { code?: number; reason?: string }) => void) | null;
  send(data: string): void;
  close(): void;
}
export type WebSocketCtor = new (url: string) => WebSocketLike;

const OPEN = 1;

interface RpcMessage {
  id?: number | string | null;
  result?: {
    data?: { type?: string; value?: { TxResult?: { result?: { code?: number; events?: RawEvent[] } } } };
  } & Record<string, unknown>;
  error?: { message?: string; data?: string };
}
interface RawEvent {
  type: string;
  attributes?: Array<{ key?: string | null; value?: string | null }>;
}

/**
 * A minimal CometBFT JSON-RPC websocket client: one `subscribe` to Tx events for `query`, plus
 * `status` calls used as connect check and liveness ping. It runs on the platform WebSocket
 * (Node 22+, undici) instead of the `ws` package that CosmJS uses: the hosted gateway could not
 * open a CosmJS socket to the ME Hub endpoint, while a plain WebSocket connected in about a second.
 */
export class NativeCometClient {
  private readonly ws: WebSocketLike;
  private nextId = 1;
  private readonly pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  private readonly opened: Promise<void>;
  private closed = false;

  constructor(
    baseUrl: string,
    query: string,
    private readonly onEvents: (evs: readonly ChainEvent[]) => void,
    private readonly onError: (reason: string) => void,
    WS: WebSocketCtor = (globalThis as unknown as { WebSocket: WebSocketCtor }).WebSocket,
  ) {
    this.ws = new WS(`${baseUrl.replace(/\/$/, '')}/websocket`);
    this.opened = new Promise<void>((resolve, reject) => {
      this.ws.onopen = () => {
        resolve();
        void this.call('subscribe', { query }).catch((e: Error) => this.fail(`subscription error: ${e.message}`));
      };
      this.ws.onerror = () => {
        reject(new Error('ws error'));
        this.fail('ws error');
      };
      this.ws.onclose = (ev) => {
        reject(new Error('ws closed'));
        this.fail(`ws closed${ev?.code ? ` (${ev.code})` : ''}`);
      };
    });
    this.opened.catch(() => {}); // surfaced through status() / onError
    this.ws.onmessage = (ev) => this.message(ev.data);
  }

  private fail(reason: string) {
    if (this.closed) return;
    this.closed = true;
    for (const p of this.pending.values()) p.reject(new Error(reason));
    this.pending.clear();
    this.onError(reason);
  }

  private message(data: unknown) {
    let msg: RpcMessage;
    try {
      msg = JSON.parse(typeof data === 'string' ? data : String(data)) as RpcMessage;
    } catch {
      return;
    }
    const tx = msg.result?.data;
    if (tx?.type === 'tendermint/event/Tx') {
      const r = tx.value?.TxResult?.result;
      if ((r?.code ?? 0) === 0 && r?.events) {
        this.onEvents(
          r.events.map((e) => ({
            type: e.type,
            attributes: (e.attributes ?? []).map((a) => ({ key: a.key ?? '', value: a.value ?? '' })),
          })),
        );
      }
      return;
    }
    if (typeof msg.id !== 'number') return;
    const p = this.pending.get(msg.id);
    if (!p) return;
    this.pending.delete(msg.id);
    if (msg.error) p.reject(new Error(msg.error.data || msg.error.message || 'rpc error'));
    else p.resolve(msg.result);
  }

  private async call(method: string, params: Record<string, unknown>): Promise<unknown> {
    await this.opened;
    if (this.closed || this.ws.readyState !== OPEN) throw new Error('ws not open');
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
    });
  }

  status(): Promise<unknown> {
    return this.call('status', {});
  }

  disconnect(): void {
    this.closed = true;
    for (const p of this.pending.values()) p.reject(new Error('disconnected'));
    this.pending.clear();
    try {
      this.ws.close();
    } catch {
      /* already closed */
    }
  }
}
