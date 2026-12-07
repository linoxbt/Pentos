import {
  GATEWAY_ERRORS,
  PENTOS_HEADERS,
  bodyHashHex,
  generateKey,
  pubkeyFromPrivate,
  randomNonceHex,
  requestPayload,
  signPayload,
  type AgentView,
  type Discovery,
  type GatewayErrorCode,
} from '@pentos/shared';

export type { AgentView, Discovery as PentosDiscovery };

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
        const res = await this.f(origin + DISCOVERY_PATH, { headers: { accept: 'application/json' } });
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
    for (const [k, v] of Object.entries(this.signRequest({ serviceId, method, url: u, body: bytes }))) headers.set(k, v);
    const res = await this.f(u, { ...rest, method, headers, body: bytes.length ? (bytes as BodyInit) : undefined });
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

  /** The contract's Agent query for this key. */
  async status(): Promise<AgentView> {
    const rpc = this.#opts.rpc ?? env('PENTOS_RPC');
    const contract = this.#opts.contract ?? env('PENTOS_CONTRACT');
    if (!rpc || !contract) throw new Error('status() needs opts.rpc and opts.contract (or PENTOS_RPC / PENTOS_CONTRACT)');
    const { CosmWasmClient } = await import('@cosmjs/cosmwasm-stargate');
    const client = await CosmWasmClient.connect(rpc);
    try {
      return (await client.queryContractSmart(contract, { agent: { agent_pubkey: this.pubkeyHex } })) as AgentView;
    } finally {
      client.disconnect();
    }
  }

  /** Vault payment through the relayer. Implemented in Phase 3. */
  async pay(_p: { to: string; amount: string; expiresInSecs?: number }): Promise<{ txHash: string }> {
    throw new Error('pay() is not implemented yet (Phase 3: relayer)');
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
