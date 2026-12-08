/**
 * Storage for the gateway's hot path: replay nonces, the atomic quota script and
 * usage accounting (spec 11.4). Production uses Upstash over REST; local dev and
 * tests use a real Redis through ioredis. MemoryStore is for unit tests and
 * single-process demos only: it is atomic because JS runs one callback at a time,
 * but it is not shared between processes.
 */

/**
 * Spec 11.4, extended to also return the agent counter.
 * KEYS[1]=human key, KEYS[2]=agent key
 * ARGV[1]=cost, ARGV[2]=human_limit, ARGV[3]=agent_limit (0 = off), ARGV[4]=ttl_seconds
 */
export const QUOTA_LUA = `
local cost = tonumber(ARGV[1])
local h = tonumber(redis.call('GET', KEYS[1]) or '0')
local a = tonumber(redis.call('GET', KEYS[2]) or '0')
if h + cost > tonumber(ARGV[2]) then return {0, 'human', h, a} end
if tonumber(ARGV[3]) > 0 and a + cost > tonumber(ARGV[3]) then return {0, 'agent', h, a} end
if cost > 0 then
  redis.call('INCRBY', KEYS[1], cost); redis.call('EXPIRE', KEYS[1], tonumber(ARGV[4]))
  redis.call('INCRBY', KEYS[2], cost); redis.call('EXPIRE', KEYS[2], tonumber(ARGV[4]))
end
return {1, 'ok', h + cost, a + cost}
`.trim();

export interface QuotaArgs {
  humanKey: string;
  agentKey: string;
  cost: number;
  humanLimit: number;
  /** 0 disables the per-agent limit */
  agentLimit: number;
  ttlSecs: number;
}

export interface QuotaResult {
  ok: boolean;
  /** which limit refused the request, or 'ok' */
  which: 'ok' | 'human' | 'agent';
  /** human counter after this call (unchanged on refusal) */
  human: number;
  agent: number;
}

export interface PentosStore {
  /** SET key 1 NX EX ttl. True if the key was new (nonce not seen). */
  claimNonce(key: string, ttlSecs: number): Promise<boolean>;
  /** Run the atomic quota script. */
  consume(args: QuotaArgs): Promise<QuotaResult>;
  /** Read counters without changing them. */
  peek(humanKey: string, agentKey: string): Promise<{ human: number; agent: number }>;
  /** HINCRBY key field by, then EXPIRE key ttl. */
  account(key: string, field: string, by: number, ttlSecs: number): Promise<void>;
  hgetall(key: string): Promise<Record<string, string>>;
  /** SET key value EX ttl */
  put(key: string, value: string, ttlSecs: number): Promise<void>;
  get(key: string): Promise<string | null>;
  /** Delete every key starting with prefix (SCAN + DEL). For demo resets and tests, not the hot path. */
  deletePrefix(prefix: string): Promise<number>;
  close?(): Promise<void>;
}

/** Escape glob metacharacters so a prefix matches literally in SCAN MATCH. */
const globEscape = (s: string) => s.replace(/[*?[\]\\]/g, '\\$&');

function parseQuotaReply(reply: unknown): QuotaResult {
  const r = reply as [number | string, string, number | string, number | string];
  if (!Array.isArray(r) || r.length < 4) throw new Error(`unexpected quota script reply: ${JSON.stringify(reply)}`);
  const which = String(r[1]);
  if (which !== 'ok' && which !== 'human' && which !== 'agent') throw new Error(`bad quota reply ${which}`);
  return { ok: Number(r[0]) === 1, which, human: Number(r[2]), agent: Number(r[3]) };
}

const quotaArgv = (a: QuotaArgs) => [a.cost, a.humanLimit, a.agentLimit, a.ttlSecs].map(String);

// ---------------------------------------------------------------- ioredis

/** Minimal slice of ioredis used here, so the type does not leak into callers. */
interface IoRedisLike {
  set(key: string, value: string, ex: 'EX', secs: number, nx: 'NX'): Promise<'OK' | null>;
  evalsha(sha: string, numKeys: number, ...args: string[]): Promise<unknown>;
  eval(script: string, numKeys: number, ...args: string[]): Promise<unknown>;
  script(cmd: 'LOAD', script: string): Promise<unknown>;
  mget(...keys: string[]): Promise<Array<string | null>>;
  multi(): { hincrby(k: string, f: string, n: number): unknown; expire(k: string, s: number): unknown; exec(): Promise<unknown> };
  hgetall(key: string): Promise<Record<string, string>>;
  setex(key: string, secs: number, value: string): Promise<unknown>;
  get(key: string): Promise<string | null>;
  scan(cursor: string, match: 'MATCH', pattern: string, count: 'COUNT', n: number): Promise<[string, string[]]>;
  del(...keys: string[]): Promise<number>;
  quit(): Promise<unknown>;
}

export class IoRedisStore implements PentosStore {
  private sha?: string;

  constructor(private readonly redis: IoRedisLike) {}

  /** Connect with ioredis to a redis:// or rediss:// URL. */
  static async connect(url: string): Promise<IoRedisStore> {
    const { Redis } = await import('ioredis');
    const client = new Redis(url, { maxRetriesPerRequest: 2, enableAutoPipelining: true });
    return new IoRedisStore(client as unknown as IoRedisLike);
  }

  async claimNonce(key: string, ttlSecs: number): Promise<boolean> {
    return (await this.redis.set(key, '1', 'EX', ttlSecs, 'NX')) === 'OK';
  }

  async consume(args: QuotaArgs): Promise<QuotaResult> {
    const params = [args.humanKey, args.agentKey, ...quotaArgv(args)];
    if (!this.sha) this.sha = String(await this.redis.script('LOAD', QUOTA_LUA));
    try {
      return parseQuotaReply(await this.redis.evalsha(this.sha, 2, ...params));
    } catch (e) {
      if (!String((e as Error).message).includes('NOSCRIPT')) throw e;
      return parseQuotaReply(await this.redis.eval(QUOTA_LUA, 2, ...params));
    }
  }

  async peek(humanKey: string, agentKey: string) {
    const [h, a] = await this.redis.mget(humanKey, agentKey);
    return { human: Number(h ?? 0), agent: Number(a ?? 0) };
  }

  async account(key: string, field: string, by: number, ttlSecs: number): Promise<void> {
    const m = this.redis.multi();
    m.hincrby(key, field, by);
    m.expire(key, ttlSecs);
    await m.exec();
  }

  hgetall(key: string) {
    return this.redis.hgetall(key);
  }

  async put(key: string, value: string, ttlSecs: number) {
    await this.redis.setex(key, ttlSecs, value);
  }

  get(key: string) {
    return this.redis.get(key);
  }

  async deletePrefix(prefix: string): Promise<number> {
    let cursor = '0';
    let n = 0;
    do {
      const [next, keys] = await this.redis.scan(cursor, 'MATCH', `${globEscape(prefix)}*`, 'COUNT', 500);
      if (keys.length) n += await this.redis.del(...keys);
      cursor = next;
    } while (cursor !== '0');
    return n;
  }

  async close() {
    await this.redis.quit();
  }
}

// ---------------------------------------------------------------- Upstash REST

interface UpstashScript {
  exec(keys: string[], args: string[]): Promise<unknown>;
}
interface UpstashLike {
  set(key: string, value: string, opts: { nx: true; ex: number }): Promise<unknown>;
  createScript(script: string): UpstashScript;
  mget(...keys: string[]): Promise<Array<unknown>>;
  multi(): { hincrby(k: string, f: string, n: number): unknown; expire(k: string, s: number): unknown; exec(): Promise<unknown> };
  hgetall(key: string): Promise<Record<string, unknown> | null>;
  set(key: string, value: string, opts: { ex: number }): Promise<unknown>;
  get(key: string): Promise<unknown>;
  scan(cursor: string | number, opts: { match: string; count: number }): Promise<[string | number, string[]]>;
  del(...keys: string[]): Promise<number>;
}

/** Upstash Redis over REST (spec 11.4: EVALSHA with EVAL fallback, via createScript). */
export class UpstashStore implements PentosStore {
  private readonly script: UpstashScript;

  constructor(private readonly redis: UpstashLike) {
    this.script = redis.createScript(QUOTA_LUA);
  }

  static async connect(opts: { url: string; token: string }): Promise<UpstashStore> {
    const { Redis } = await import('@upstash/redis');
    // automaticDeserialization off: counters stay strings, as with ioredis
    const client = new Redis({ url: opts.url, token: opts.token, automaticDeserialization: false });
    return new UpstashStore(client as unknown as UpstashLike);
  }

  async claimNonce(key: string, ttlSecs: number): Promise<boolean> {
    return (await this.redis.set(key, '1', { nx: true, ex: ttlSecs })) === 'OK';
  }

  async consume(args: QuotaArgs): Promise<QuotaResult> {
    return parseQuotaReply(await this.script.exec([args.humanKey, args.agentKey], quotaArgv(args)));
  }

  async peek(humanKey: string, agentKey: string) {
    const [h, a] = await this.redis.mget(humanKey, agentKey);
    return { human: Number(h ?? 0), agent: Number(a ?? 0) };
  }

  async account(key: string, field: string, by: number, ttlSecs: number): Promise<void> {
    const m = this.redis.multi();
    m.hincrby(key, field, by);
    m.expire(key, ttlSecs);
    await m.exec();
  }

  async hgetall(key: string): Promise<Record<string, string>> {
    const r = (await this.redis.hgetall(key)) ?? {};
    return Object.fromEntries(Object.entries(r).map(([k, v]) => [k, String(v)]));
  }

  async put(key: string, value: string, ttlSecs: number) {
    await this.redis.set(key, value, { ex: ttlSecs });
  }

  async get(key: string) {
    const v = await this.redis.get(key);
    return v == null ? null : String(v);
  }

  async deletePrefix(prefix: string): Promise<number> {
    let cursor: string | number = 0;
    let n = 0;
    do {
      const [next, keys]: [string | number, string[]] = await this.redis.scan(cursor, { match: `${globEscape(prefix)}*`, count: 500 });
      if (keys.length) n += await this.redis.del(...keys);
      cursor = next;
    } while (String(cursor) !== '0');
    return n;
  }

}

// ---------------------------------------------------------------- memory

export class MemoryStore implements PentosStore {
  private readonly kv = new Map<string, { v: number; exp: number }>();
  private readonly hashes = new Map<string, { h: Map<string, number>; exp: number }>();

  constructor(private readonly now: () => number = Date.now) {}

  private live(key: string): number | undefined {
    const e = this.kv.get(key);
    if (!e) return undefined;
    if (e.exp <= this.now()) {
      this.kv.delete(key);
      return undefined;
    }
    return e.v;
  }

  async claimNonce(key: string, ttlSecs: number): Promise<boolean> {
    if (this.live(key) !== undefined) return false;
    this.kv.set(key, { v: 1, exp: this.now() + ttlSecs * 1000 });
    return true;
  }

  async consume(a: QuotaArgs): Promise<QuotaResult> {
    const h = this.live(a.humanKey) ?? 0;
    const ag = this.live(a.agentKey) ?? 0;
    if (h + a.cost > a.humanLimit) return { ok: false, which: 'human', human: h, agent: ag };
    if (a.agentLimit > 0 && ag + a.cost > a.agentLimit) return { ok: false, which: 'agent', human: h, agent: ag };
    if (a.cost > 0) {
      const exp = this.now() + a.ttlSecs * 1000;
      this.kv.set(a.humanKey, { v: h + a.cost, exp });
      this.kv.set(a.agentKey, { v: ag + a.cost, exp });
    }
    return { ok: true, which: 'ok', human: h + a.cost, agent: ag + a.cost };
  }

  async peek(humanKey: string, agentKey: string) {
    return { human: this.live(humanKey) ?? 0, agent: this.live(agentKey) ?? 0 };
  }

  async account(key: string, field: string, by: number, ttlSecs: number): Promise<void> {
    let e = this.hashes.get(key);
    if (!e || e.exp <= this.now()) {
      e = { h: new Map(), exp: 0 };
      this.hashes.set(key, e);
    }
    e.h.set(field, (e.h.get(field) ?? 0) + by);
    e.exp = this.now() + ttlSecs * 1000;
  }

  async hgetall(key: string): Promise<Record<string, string>> {
    const e = this.hashes.get(key);
    if (!e || e.exp <= this.now()) return {};
    return Object.fromEntries([...e.h].map(([k, v]) => [k, String(v)]));
  }

  private readonly strings = new Map<string, { v: string; exp: number }>();

  async put(key: string, value: string, ttlSecs: number) {
    this.strings.set(key, { v: value, exp: this.now() + ttlSecs * 1000 });
  }

  async get(key: string) {
    const e = this.strings.get(key);
    if (!e || e.exp <= this.now()) return null;
    return e.v;
  }
  async deletePrefix(prefix: string): Promise<number> {
    let n = 0;
    for (const m of [this.kv, this.hashes, this.strings] as Array<Map<string, unknown>>) {
      for (const key of [...m.keys()]) {
        if (key.startsWith(prefix)) {
          m.delete(key);
          n++;
        }
      }
    }
    return n;
  }

}

export type StoreConfig =
  | PentosStore
  | { url: string; token: string } // Upstash REST
  | { url: string }; // redis:// or rediss://

export async function createStore(cfg: StoreConfig): Promise<PentosStore> {
  if (typeof (cfg as PentosStore).consume === 'function') return cfg as PentosStore;
  const c = cfg as { url: string; token?: string };
  if (c.token) return UpstashStore.connect({ url: c.url, token: c.token });
  if (/^rediss?:\/\//.test(c.url)) return IoRedisStore.connect(c.url);
  throw new Error('redis config needs { url, token } for Upstash or a redis:// url');
}
