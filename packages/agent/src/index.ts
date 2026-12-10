import { GATEWAY_ERRORS, PENTOS_HEADERS, bodyHashHex, generateKey, payPayload, pubkeyFromPrivate, randomNonceHex, requestPayload, signPayload, type AgentView, type Discovery, type GatewayErrorCode, type ServiceView, cometClient } from '@pentos/shared';
import type { CosmWasmClient } from '@cosmjs/cosmwasm-stargate';

export type { AgentView, ServiceView, Discovery as PentosDiscovery };

export const QUOTA_PROBE_PATH = '/pentos/v1/quota';
export const DISCOVERY_PATH = '/.well-known/pentos.json';

export interface PentosOpts {
  rpc?: string;
  contract?: string;
  chainId?: string;
  relayerUrl?: string;
  /** fetch implementation, defaults to globalThis.fetch */
  fetch?: typeof fetch;
  /** milliseconds clock, for tests */
  now?: () => number;
  /** override the contract Agent query (tests, custom transports) */
  queryAgent?: (pubkeyHex: string) => Promise<AgentView>;
  /**
   * Before signing a request for a service id, check on-chain that the id is
   * registered and that its registered URL has the origin being called, so a
   * host cannot claim another service's id and replay the signed request there
   * (audit S9). Default: on whenever a chain reader is available (queryService,
   * or rpc + contract); `true` makes a missing reader an error; `false` skips
   * the check (local tests).
   */
  verifyService?: boolean;
  /** override the contract Service query (tests, custom transports) */
  queryService?: (serviceId: string) => Promise<ServiceView | null>;
  /** how long a verified (service id, origin) pair is trusted; default 10 minutes */
  serviceCacheMs?: number;
}

/** The service id a host claims does not belong to it (audit S9). Nothing was signed or sent. */
export class ServiceVerificationError extends Error {
  constructor(
    readonly code: 'service_not_registered' | 'service_origin_mismatch' | 'service_url_invalid' | 'no_chain_reader',
    message: string,
  ) {
    super(message);
    this.name = 'ServiceVerificationError';
  }
}

export class PentosError extends Error {
  constructor(
    readonly status: number,
    readonly code: GatewayErrorCode | string,
    readonly remaining?: number,
    readonly resetsAt?: number,
    readonly body?: unknown,
  ) {
    super(`pentos ${status} ${code}`);
    this.name = 'PentosError';
  }
}

export type PentosFetchInit = Omit<RequestInit, 'body'> & {
  body?: string | Uint8Array | ArrayBuffer | URLSearchParams | Blob | null;
  serviceId?: string;
};

const env = (k: string): string | undefined =>
  typeof process !== 'undefined' && process.env ? process.env[k] : undefined;

async function toBytes(body: PentosFetchInit['body'], headers: Headers): Promise<Uint8Array> {
  if (body == null) return new Uint8Array();
  if (typeof body === 'string') return new TextEncoder().encode(body);
  if (body instanceof Uint8Array) return body;
  if (body instanceof ArrayBuffer) return new Uint8Array(body);
  if (body instanceof URLSearchParams) {
    if (!headers.has('content-type')) headers.set('content-type', 'application/x-www-form-urlencoded;charset=UTF-8');
    return new TextEncoder().encode(body.toString());
  }
  if (typeof Blob !== 'undefined' && body instanceof Blob) {
    if (body.type && !headers.has('content-type')) headers.set('content-type', body.type);
    return new Uint8Array(await body.arrayBuffer());
  }
  throw new TypeError('pentos fetch: body must be a string, bytes, URLSearchParams or Blob (streams and FormData cannot be hashed up front)');
}

const num = (v: string | null | undefined) => (v == null || v === '' ? undefined : Number(v));

/**
 * An agent identity: a secp256k1 key the human registered on-chain. The SDK never
 * logs or serialises the private key.
 */
export class PentosAgent {
  readonly pubkeyHex: string;
  readonly #sk: string;
  readonly #opts: PentosOpts;
  readonly #discovered = new Map<string, Promise<Discovery>>();
  readonly #verified = new Map<string, { p: Promise<void>; exp: number }>();
  #client?: Promise<CosmWasmClient>;
  /** serialises pay() on this instance (audit B10) */
  #payTail: Promise<unknown> = Promise.resolve();
  /** next pay nonce, known locally after a success; undefined = read it from the chain */
  #nextNonce?: number;

  private constructor(privateKeyHex: string, opts: PentosOpts = {}) {
    if (!/^[0-9a-f]{64}$/i.test(privateKeyHex)) throw new Error('private key must be 32 bytes hex');
    this.#sk = privateKeyHex.toLowerCase();
    this.pubkeyHex = pubkeyFromPrivate(this.#sk);
    this.#opts = opts;
  }

  static generate(opts?: PentosOpts): { agent: PentosAgent; privateKeyHex: string; pubkeyHex: string } {
    const { privateKeyHex, pubkeyHex } = generateKey();
    return { agent: new PentosAgent(privateKeyHex, opts), privateKeyHex, pubkeyHex };
  }

  static fromKey(privateKeyHex: string, opts?: PentosOpts): PentosAgent {
    return new PentosAgent(privateKeyHex, opts);
  }

  toJSON() {
    return { pubkeyHex: this.pubkeyHex };
  }

  [Symbol.for('nodejs.util.inspect.custom')]() {
    return `PentosAgent(${this.pubkeyHex})`;
  }

  private get f(): typeof fetch {
    return this.#opts.fetch ?? globalThis.fetch.bind(globalThis);
  }

  private nowSecs(): number {
    return Math.floor((this.#opts.now?.() ?? Date.now()) / 1000);
  }

  /** GET {origin}/.well-known/pentos.json, cached per origin. */
  discover(baseUrl: string): Promise<Discovery> {
    const origin = new URL(baseUrl).origin;
    let p = this.#discovered.get(origin);
    if (!p) {
      p = (async () => {
        // no redirects: the discovery document must come from the origin itself
        const res = await this.f(origin + DISCOVERY_PATH, { headers: { accept: 'application/json' }, redirect: 'manual' });
        if (!res.ok) throw new Error(`discovery failed at ${origin}: HTTP ${res.status}`);
        const d = (await res.json()) as Discovery;
        if (d?.pentos !== '1' || typeof d.service_id !== 'string') {
          throw new Error(`${origin} does not serve a Pentos discovery document`);
        }
        return d;
      })();
      p.catch(() => this.#discovered.delete(origin));
      this.#discovered.set(origin, p);
    }
    return p;
  }

  /**
   * Build the four X-Pentos-* headers for a request. Exposed for custom
   * transports; fetch() uses it.
   */
  signRequest(p: { serviceId: string; method: string; url: string | URL; body?: Uint8Array | string }): Record<string, string> {
    const u = new URL(p.url);
    const ts = this.nowSecs();
    const nonce = randomNonceHex();
    const payload = requestPayload({
      serviceId: p.serviceId,
      method: p.method.toUpperCase(),
      pathAndQuery: u.pathname + u.search,
      bodySha256Hex: bodyHashHex(p.body ?? ''),
      ts,
      nonceHex: nonce,
    });
    return {
      [PENTOS_HEADERS.agent]: this.pubkeyHex,
      [PENTOS_HEADERS.ts]: String(ts),
      [PENTOS_HEADERS.nonce]: nonce,
      [PENTOS_HEADERS.sig]: signPayload(this.#sk, payload),
    };
  }

  /**
   * Signed fetch. Hashes the exact bytes it sends. Throws PentosError when the
   * gateway answers with a Pentos error code; other responses are returned as is.
   * Redirects are returned, not followed, unless init.redirect says otherwise.
   */
  async fetch(url: string | URL, init: PentosFetchInit = {}): Promise<Response> {
    const { serviceId: sid, body, ...rest } = init;
    const u = new URL(url);
    const method = (rest.method ?? 'GET').toUpperCase();
    const headers = new Headers(rest.headers);
    const bytes = await toBytes(body, headers);
    if (bytes.length && (method === 'GET' || method === 'HEAD')) throw new TypeError(`${method} cannot have a body`);
    if (bytes.length && !headers.has('content-type') && typeof body === 'string') {
      headers.set('content-type', 'text/plain;charset=UTF-8');
    }
    const serviceId = sid ?? (await this.discover(u.origin)).service_id;
    await this.verifyService(serviceId, u.origin);
    for (const [k, v] of Object.entries(this.signRequest({ serviceId, method, url: u, body: bytes }))) headers.set(k, v);
    // Redirects are not followed unless the caller asks: following one would send
    // the signed X-Pentos-* headers to whatever origin the redirect names.
    const res = await this.f(u, { ...rest, redirect: rest.redirect ?? 'manual', method, headers, body: bytes.length ? (bytes as BodyInit) : undefined });
    await throwIfPentosError(res);
    return res;
  }

  /** Quota left for this agent's human at a service (signed HEAD probe, consumes nothing). */
  async quota(baseUrl: string, serviceId?: string): Promise<{ remaining: number; resetsAt: number }> {
    const u = new URL(QUOTA_PROBE_PATH, new URL(baseUrl).origin);
    const res = await this.fetch(u, { method: 'HEAD', serviceId });
    const remaining = num(res.headers.get(PENTOS_HEADERS.remaining));
    const resetsAt = num(res.headers.get(PENTOS_HEADERS.resetsAt));
    if (remaining === undefined || resetsAt === undefined) {
      throw new Error(`${u.origin} did not return quota headers (HTTP ${res.status})`);
    }
    return { remaining, resetsAt };
  }

  private chainConfig(): { rpc?: string; contract?: string } {
    return { rpc: this.#opts.rpc ?? env('PENTOS_RPC'), contract: this.#opts.contract ?? env('PENTOS_CONTRACT') };
  }

  /** One CosmWasm client per instance, connected on first use (and again after a failed connect). */
  private async query<T>(msg: object, what: string): Promise<T> {
    const { rpc, contract } = this.chainConfig();
    if (!rpc || !contract) throw new Error(`${what} needs opts.rpc and opts.contract (or PENTOS_RPC / PENTOS_CONTRACT)`);
    if (!this.#client) {
      const p = import('@cosmjs/cosmwasm-stargate').then(({ CosmWasmClient }) => cometClient(rpc).then((c) => CosmWasmClient.create(c)));
      p.catch(() => {
        if (this.#client === p) this.#client = undefined;
      });
      this.#client = p;
    }
    const client = await this.#client;
    return (await client.queryContractSmart(contract, msg)) as T;
  }

  /** Disconnect the chain client, if one was opened. The agent stays usable (it reconnects on demand). */
  async close(): Promise<void> {
    const c = this.#client;
    this.#client = undefined;
    if (c) (await c.catch(() => undefined))?.disconnect();
  }

  /** The contract's Agent query for this key. */
  async status(): Promise<AgentView> {
    if (this.#opts.queryAgent) return this.#opts.queryAgent(this.pubkeyHex);
    return this.query<AgentView>({ agent: { agent_pubkey: this.pubkeyHex } }, 'status()');
  }

  /**
   * Check that `serviceId` is registered on-chain with a URL on `origin`
   * (audit S9). Cached per (service id, origin). Throws ServiceVerificationError.
   * fetch() and quota() call this before signing; call it yourself before using
   * signRequest() with a custom transport.
   */
  async verifyService(serviceId: string, origin: string): Promise<void> {
    const mode = this.#opts.verifyService;
    if (mode === false) return;
    const { rpc, contract } = this.chainConfig();
    const reader =
      this.#opts.queryService ??
      (rpc && contract ? (id: string) => this.query<ServiceView | null>({ service: { service_id: id } }, 'service verification') : undefined);
    if (!reader) {
      if (mode === true) {
        throw new ServiceVerificationError('no_chain_reader', 'verifyService needs opts.rpc and opts.contract (or queryService) to read the service registry');
      }
      return;
    }
    const want = new URL(origin).origin;
    const key = `${serviceId}\n${want}`;
    const now = this.#opts.now?.() ?? Date.now();
    const hit = this.#verified.get(key);
    if (hit && hit.exp > now) return hit.p;
    const p = (async () => {
      const svc = await reader(serviceId);
      if (!svc) throw new ServiceVerificationError('service_not_registered', `service "${serviceId}" claimed by ${want} is not registered on-chain`);
      let registered: string;
      try {
        registered = new URL(svc.url).origin;
      } catch {
        throw new ServiceVerificationError('service_url_invalid', `service "${serviceId}" has no valid registered url`);
      }
      if (registered !== want) {
        throw new ServiceVerificationError(
          'service_origin_mismatch',
          `service "${serviceId}" is registered at ${registered}, not ${want}: refusing to sign a request for it`,
        );
      }
    })();
    p.catch(() => {
      if (this.#verified.get(key)?.p === p) this.#verified.delete(key);
    });
    this.#verified.set(key, { p, exp: now + (this.#opts.serviceCacheMs ?? 600_000) });
    return p;
  }

  /** Run pays one at a time on this instance, so two concurrent pays never sign the same nonce (audit B10). */
  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.#payTail.then(fn, fn);
    this.#payTail = run.catch(() => undefined);
    return run;
  }

  /**
   * Pay from the human's vault through a relayer (spec 6.3.4, 12). Signs
   * pentos/pay/v1|... with the next nonce (status().nonce + 1, then a local
   * counter after each success), posts it, and on BadNonce resyncs from the chain
   * and retries once. Concurrent calls on one instance run one at a time. Throws
   * PentosError { status, code } where code is the contract error
   * (HumanCapExceeded, AgentCapExceeded, ...) or a relayer code.
   */
  async pay(p: { to: string; amount: string | bigint; expiresInSecs?: number }): Promise<{ txHash: string; height: number }> {
    const relayer = this.#opts.relayerUrl ?? env('PENTOS_RELAYER_URL');
    const chainId = this.#opts.chainId ?? env('PENTOS_CHAIN_ID');
    const contract = this.#opts.contract ?? env('PENTOS_CONTRACT');
    if (!relayer || !chainId || !contract) {
      throw new Error('pay() needs relayerUrl, chainId and contract (opts or PENTOS_RELAYER_URL / PENTOS_CHAIN_ID / PENTOS_CONTRACT)');
    }
    const amount = String(p.amount);
    if (!/^[1-9][0-9]*$/.test(amount)) throw new TypeError('amount must be a positive integer in base units (umec)');
    const ttl = p.expiresInSecs ?? 120;
    // keep any base path: new URL('/v1/pay', 'https://h/relayer/') would drop "/relayer"
    const payUrl = new URL('v1/pay', relayer.endsWith('/') ? relayer : `${relayer}/`);
    return this.exclusive(async () => {
      for (let attempt = 0; ; attempt++) {
        const nonce = this.#nextNonce ?? (await this.status()).nonce + 1;
        const expiry = this.nowSecs() + ttl;
        const sig = signPayload(
          this.#sk,
          payPayload({ chainId, contract, agentPubkey: this.pubkeyHex, to: p.to, amount, nonce, expiry }),
        );
        let res: Response;
        try {
          res = await this.f(payUrl, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ agent_pubkey: this.pubkeyHex, to: p.to, amount, nonce, expiry, sig }),
          });
        } catch (e) {
          this.#nextNonce = undefined; // unknown whether it landed: resync next time
          throw e;
        }
        const body = (await res.json().catch(() => ({}))) as { tx_hash?: string; height?: number; reason?: string };
        if (res.ok && body.tx_hash) {
          this.#nextNonce = nonce + 1;
          return { txHash: body.tx_hash, height: body.height ?? 0 };
        }
        // a refusal usually leaves the nonce unused, but a timeout may not: resync from the chain
        this.#nextNonce = undefined;
        if (attempt === 0 && body.reason === 'BadNonce') continue;
        throw new PentosError(res.status, body.reason ?? `http_${res.status}`, undefined, undefined, body);
      }
    });
  }
}

/** Turn a Pentos gateway error response into a PentosError. Leaves other responses alone. */
export async function throwIfPentosError(res: Response): Promise<void> {
  if (res.ok || res.status < 400) return;
  const fromHeader = res.headers.get('x-pentos-error') ?? undefined;
  let body: { error?: string; remaining?: number; resets_at?: number } | undefined;
  if (/json/i.test(res.headers.get('content-type') ?? '')) {
    body = await res.clone().json().catch(() => undefined);
  }
  const code = body?.error ?? fromHeader;
  if (!code || !(code in GATEWAY_ERRORS)) return;
  throw new PentosError(
    res.status,
    code,
    body?.remaining ?? num(res.headers.get(PENTOS_HEADERS.remaining)),
    body?.resets_at ?? num(res.headers.get(PENTOS_HEADERS.resetsAt)),
    body,
  );
}
