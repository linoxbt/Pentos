/**
 * A CometBFT RPC connection that survives an HTTP POST outage.
 *
 * ME Hub's public RPC sits behind a load balancer that has been seen answering every
 * JSON-RPC POST with 503 while GET on the same host kept working (mechain_400-1,
 * 2026-12-10). CosmJS sends everything, reads included, as POST. So each request goes
 * as POST first; on a 502/503/504 it is retried as a CometBFT URI request (GET), and POST
 * is skipped for a while before being tried again. GET works from browsers, serverless
 * functions and behind HTTP proxies alike. A tx too big for a URL (a wasm upload) still
 * needs POST.
 *
 * Use it wherever a client would call `X.connect(rpc)`:
 *   CosmWasmClient.create(await cometClient(rpc))
 *   SigningCosmWasmClient.createWithSigner(await cometClient(rpc), signer, opts)
 */
import type { CometClient, RpcClient } from '@cosmjs/tendermint-rpc';

type Request = Parameters<RpcClient['execute']>[0];
type Response = Awaited<ReturnType<RpcClient['execute']>>;

/** What CosmJS's HttpClient throws for a gateway error. */
export const GATEWAY_DOWN = /Bad status on response: 50[234]\b/;

export interface CometClientOptions {
  /** per-request timeout, HTTP and websocket (default 15 s) */
  timeoutMs?: number;
  /** how long to stay on GET after a POST gateway error (default 5 min) */
  preferGetMs?: number;
  /** called when a request switches to GET */
  onFallback?: (reason: string) => void;
}

function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let t: ReturnType<typeof setTimeout>;
  return Promise.race([
    p,
    new Promise<never>((_, rej) => {
      t = setTimeout(() => rej(new Error(`${what} timed out after ${ms} ms`)), ms);
    }),
  ]).finally(() => clearTimeout(t));
}

/** Params whose JSON-RPC value is base64 bytes; CometBFT's URI form wants 0x-hex. */
const BASE64_BYTES = new Set(['tx', 'hash']);
/** Params whose JSON-RPC value is already hex bytes. */
const HEX_BYTES = new Set(['data']);

function base64ToHex(b64: string): string {
  const bin = atob(b64);
  let hex = '';
  for (let i = 0; i < bin.length; i++) hex += bin.charCodeAt(i).toString(16).padStart(2, '0');
  return hex;
}

/** One JSON-RPC request as a CometBFT URI request: GET {rpc}/{method}?k=v. */
export function uriFor(rpc: string, request: Request): string {
  const u = new URL(rpc);
  u.pathname = `${u.pathname.replace(/\/$/, '')}/${request.method}`;
  const parts: string[] = [];
  const params = (request.params ?? {}) as Record<string, unknown>;
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null) continue;
    let arg: string;
    if (typeof v === 'boolean') arg = String(v);
    else if (typeof v === 'string' && BASE64_BYTES.has(k)) arg = `0x${base64ToHex(v)}`;
    else if (typeof v === 'string' && HEX_BYTES.has(k)) arg = `0x${v}`;
    else arg = JSON.stringify(v); // strings and int64-as-string stay quoted; cmtjson parses both
    parts.push(`${encodeURIComponent(k)}=${encodeURIComponent(arg)}`);
  }
  u.search = parts.length ? `?${parts.join('&')}` : '';
  return u.href;
}

/** RpcClient over CometBFT's URI (GET) interface. */
export class GetRpcClient implements RpcClient {
  constructor(
    private readonly rpc: string,
    private readonly timeoutMs: number,
    private readonly fetchImpl: typeof fetch = (...a) => fetch(...a),
  ) {}

  async execute(request: Request): Promise<Response> {
    const res = await this.fetchImpl(uriFor(this.rpc, request), { signal: AbortSignal.timeout(this.timeoutMs) });
    const body = (await res.json().catch(() => undefined)) as { result?: unknown; error?: { code: number; message: string; data?: string } } | undefined;
    if (body?.error) throw new Error(`JSON RPC error: code=${body.error.code}, message=${body.error.message}, data=${body.error.data ?? ''}`);
    if (!res.ok || !body || !('result' in body)) throw new Error(`Bad status on response: ${res.status}`);
    return { jsonrpc: '2.0', id: request.id, result: body.result } as Response;
  }

  disconnect(): void {}
}

export class FallbackRpcClient implements RpcClient {
  private getUntil = 0;

  constructor(
    private readonly post: RpcClient,
    private readonly get: RpcClient,
    private readonly o: { preferGetMs: number; onFallback?: (reason: string) => void; now?: () => number },
  ) {}

  private now(): number {
    return this.o.now?.() ?? Date.now();
  }

  async execute(request: Request): Promise<Response> {
    if (this.now() < this.getUntil) return this.get.execute(request);
    try {
      return await this.post.execute(request);
    } catch (e) {
      const msg = (e as Error)?.message ?? String(e);
      if (!GATEWAY_DOWN.test(msg)) throw e;
      this.getUntil = this.now() + this.o.preferGetMs;
      this.o.onFallback?.(`${request.method}: ${msg}; retrying as GET`);
      return this.get.execute(request);
    }
  }

  disconnect(): void {
    this.post.disconnect();
    this.get.disconnect();
  }
}

/** A CometClient for `rpc` (version-detected like connectComet) with the GET fallback. */
export async function cometClient(rpc: string, opts: CometClientOptions = {}): Promise<CometClient> {
  const t = await import('@cosmjs/tendermint-rpc');
  const timeoutMs = opts.timeoutMs ?? 15_000;
  const o = { preferGetMs: opts.preferGetMs ?? 5 * 60_000, onFallback: opts.onFallback };
  const rpcClient = () => new FallbackRpcClient(new t.HttpClient(rpc, timeoutMs), new GetRpcClient(rpc, timeoutMs), o);
  const tm37 = t.Tendermint37Client.create(rpcClient());
  const version = (await withTimeout(tm37.status(), timeoutMs, 'rpc status')).nodeInfo.version;
  if (version.startsWith('0.38.')) {
    tm37.disconnect();
    return t.Comet38Client.create(rpcClient());
  }
  if (version.startsWith('1.')) {
    tm37.disconnect();
    return t.Comet1Client.create(rpcClient());
  }
  return tm37;
}
