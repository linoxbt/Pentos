/**
 * Storage for the gateway's hot path: replay nonces, the atomic quota script and
 * usage accounting (spec 11.4). Production uses Upstash over REST; local dev and
 * tests use a real Redis through ioredis. MemoryStore is for unit tests and
 * single-process demos only: it is atomic because JS runs one callback at a time,
 * but it is not shared between processes.
 */

/**
 * Spec 11.4, extended to also return the agent counter and (optionally) to
 * account usage for receipts in the same atomic step, so a request can never be
 * charged quota without being counted in the epoch's usage hash, or vice versa.
 * KEYS[1]=human key, KEYS[2]=agent key, KEYS[3]=usage hash (optional)
 * ARGV[1]=cost, ARGV[2]=human_limit, ARGV[3]=agent_limit (0 = off), ARGV[4]=ttl_seconds
 * ARGV[5]=usage field (did_hash), ARGV[6]=usage ttl_seconds (only with KEYS[3])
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
  if #KEYS >= 3 then
    redis.call('HINCRBY', KEYS[3], ARGV[5], cost); redis.call('EXPIRE', KEYS[3], tonumber(ARGV[6]))
  end
end
return {1, 'ok', h + cost, a + cost}
`.trim();

/**
 * Undo one admitted consume() (the handler failed with a 5xx). Counters never
 * go below 0; the usage field is only touched when KEYS[3] is given.
 * KEYS[1]=human key, KEYS[2]=agent key, KEYS[3]=usage hash (optional)
 * ARGV[1]=cost, ARGV[2]=usage field
 */
export const REFUND_LUA = `
local cost = tonumber(ARGV[1])
for i = 1, 2 do
  local v = tonumber(redis.call('GET', KEYS[i]) or '0')
  if v > 0 then redis.call('DECRBY', KEYS[i], math.min(cost, v)) end
end
if #KEYS >= 3 then
  local u = tonumber(redis.call('HGET', KEYS[3], ARGV[2]) or '0')
  if u > cost then redis.call('HINCRBY', KEYS[3], ARGV[2], -cost)
  elseif u > 0 then redis.call('HDEL', KEYS[3], ARGV[2]) end
end
return 1
`.trim();

/** Compare-and-delete for claim(): only the holder's token releases the lock. */
export const RELEASE_LUA = `
if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end
return 0
`.trim();

export interface QuotaArgs {
  humanKey: string;
  agentKey: string;
  cost: number;
  humanLimit: number;
  /** 0 disables the per-agent limit */
  agentLimit: number;
  ttlSecs: number;
  /**
   * Optional: HINCRBY usageKey usageField cost (and EXPIRE usageTtlSecs) inside
   * the same atomic step, only when the request is admitted and cost > 0.
   */
  usageKey?: string;
  usageField?: string;
  usageTtlSecs?: number;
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
  /**
   * Optional (additive): undo one admitted consume(), with the same args. The
   * guard calls it when the handler answers 5xx. Stores without it do not refund.
   */
  refund?(args: QuotaArgs): Promise<void>;
  /**
   * Optional (additive): SET key token NX EX ttl, a lease-style lock. True if
   * this caller now holds it. Without it the guard falls back to claimNonce().
   */
  claim?(key: string, token: string, ttlSecs: number): Promise<boolean>;
  /** Optional: delete key only if it still holds token. */
  release?(key: string, token: string): Promise<void>;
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

const hasUsage = (a: QuotaArgs) => !!a.usageKey && a.usageField !== undefined;
const quotaKeys = (a: QuotaArgs) => (hasUsage(a) ? [a.humanKey, a.agentKey, a.usageKey!] : [a.humanKey, a.agentKey]);
const quotaArgv = (a: QuotaArgs) => {
  const base = [a.cost, a.humanLimit, a.agentLimit, a.ttlSecs].map(String);
  return hasUsage(a) ? [...base, a.usageField!, String(a.usageTtlSecs ?? a.ttlSecs)] : base;
};
const refundArgv = (a: QuotaArgs) => [String(a.cost), a.usageField ?? ''];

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
  private readonly shas = new Map<string, string>();

  constructor(private readonly redis: IoRedisLike) {}

  /** Connect with ioredis to a redis:// or rediss:// URL. */
  static async connect(url: string): Promise<IoRedisStore> {
    const { Redis } = await import('ioredis');
    const client = new Redis(url, { maxRetriesPerRequest: 2, enableAutoPipelining: true });
    return new IoRedisStore(client as unknown as IoRedisLike);
  }

  /** EVALSHA with an EVAL fallback on NOSCRIPT. */
  private async run(script: string, keys: string[], argv: string[]): Promise<unknown> {
    let sha = this.shas.get(script);
    if (!sha) {
      sha = String(await this.redis.script('LOAD', script));
      this.shas.set(script, sha);
    }
    try {
      return await this.redis.evalsha(sha, keys.length, ...keys, ...argv);
    } catch (e) {
      if (!String((e as Error).message).includes('NOSCRIPT')) throw e;
      return this.redis.eval(script, keys.length, ...keys, ...argv);
    }
  }

  async claimNonce(key: string, ttlSecs: number): Promise<boolean> {
    return (await this.redis.set(key, '1', 'EX', ttlSecs, 'NX')) === 'OK';
  }

  async consume(args: QuotaArgs): Promise<QuotaResult> {
    return parseQuotaReply(await this.run(QUOTA_LUA, quotaKeys(args), quotaArgv(args)));
  }

  async refund(args: QuotaArgs): Promise<void> {
    await this.run(REFUND_LUA, quotaKeys(args), refundArgv(args));
  }

  async claim(key: string, token: string, ttlSecs: number): Promise<boolean> {
    return (await this.redis.set(key, token, 'EX', ttlSecs, 'NX')) === 'OK';
  }

  async release(key: string, token: string): Promise<void> {
    await this.run(RELEASE_LUA, [key], [token]);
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
  private refundScript?: UpstashScript;
  private releaseScript?: UpstashScript;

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
    return parseQuotaReply(await this.script.exec(quotaKeys(args), quotaArgv(args)));
  }

  async refund(args: QuotaArgs): Promise<void> {
    this.refundScript ??= this.redis.createScript(REFUND_LUA);
    await this.refundScript.exec(quotaKeys(args), refundArgv(args));
  }

  async claim(key: string, token: string, ttlSecs: number): Promise<boolean> {
    return (await this.redis.set(key, token, { nx: true, ex: ttlSecs })) === 'OK';
  }

  async release(key: string, token: string): Promise<void> {
    this.releaseScript ??= this.redis.createScript(RELEASE_LUA);
    await this.releaseScript.exec([key], [token]);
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

export interface MemoryStoreOptions {
  /**
   * Sweep every expired key at most this often (amortised over normal calls),
   * default 30 s. Without it, nonces and hashes never read again would stay in
   * memory forever.
   */
  sweepEveryMs?: number;
}

/**
 * In-process store. SINGLE PROCESS ONLY: quotas, nonces and receipt locks are
 * not shared, so two instances behind a load balancer would each grant the full
 * quota and accept each other's replays. Use Redis or Upstash for anything with
 * more than one process. Expired keys are swept every `sweepEveryMs`.
 */
export class MemoryStore implements PentosStore {
  /** Always true: this store is never shared between processes. */
  readonly singleProcess = true;
  private readonly kv = new Map<string, { v: number; exp: number }>();
  private readonly hashes = new Map<string, { h: Map<string, number>; exp: number }>();
  private readonly strings = new Map<string, { v: string; exp: number }>();
  private readonly sweepEvery: number;
  private lastSweep: number;

  constructor(
    private readonly now: () => number = Date.now,
    opts: MemoryStoreOptions = {},
  ) {
    this.sweepEvery = opts.sweepEveryMs ?? 30_000;
    this.lastSweep = this.now();
  }

  /** Drop every expired key now. Returns how many were removed. */
  sweep(): number {
    const t = this.now();
    this.lastSweep = t;
    let n = 0;
    for (const m of [this.kv, this.hashes, this.strings] as Array<Map<string, { exp: number }>>) {
      for (const [k, e] of m) {
        if (e.exp <= t) {
          m.delete(k);
          n++;
        }
      }
    }
    return n;
  }

  private maybeSweep() {
    if (this.now() - this.lastSweep >= this.sweepEvery) this.sweep();
  }

  /** Keys held, expired or not yet swept (tests and monitoring). */
  size(): number {
    return this.kv.size + this.hashes.size + this.strings.size;
  }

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
    this.maybeSweep();
    if (this.live(key) !== undefined) return false;
    this.kv.set(key, { v: 1, exp: this.now() + ttlSecs * 1000 });
    return true;
  }

  async consume(a: QuotaArgs): Promise<QuotaResult> {
    this.maybeSweep();
    const h = this.live(a.humanKey) ?? 0;
    const ag = this.live(a.agentKey) ?? 0;
    if (h + a.cost > a.humanLimit) return { ok: false, which: 'human', human: h, agent: ag };
    if (a.agentLimit > 0 && ag + a.cost > a.agentLimit) return { ok: false, which: 'agent', human: h, agent: ag };
    if (a.cost > 0) {
      const exp = this.now() + a.ttlSecs * 1000;
      this.kv.set(a.humanKey, { v: h + a.cost, exp });
      this.kv.set(a.agentKey, { v: ag + a.cost, exp });
      if (hasUsage(a)) this.hincr(a.usageKey!, a.usageField!, a.cost, a.usageTtlSecs ?? a.ttlSecs);
    }
    return { ok: true, which: 'ok', human: h + a.cost, agent: ag + a.cost };
  }

  async refund(a: QuotaArgs): Promise<void> {
    for (const k of [a.humanKey, a.agentKey]) {
      const v = this.live(k);
      if (v && v > 0) this.kv.set(k, { v: Math.max(0, v - a.cost), exp: this.kv.get(k)!.exp });
    }
    if (hasUsage(a)) {
      const e = this.hashes.get(a.usageKey!);
      if (e && e.exp > this.now()) {
        const u = e.h.get(a.usageField!) ?? 0;
        if (u > a.cost) e.h.set(a.usageField!, u - a.cost);
        else e.h.delete(a.usageField!);
      }
    }
  }

  async peek(humanKey: string, agentKey: string) {
    return { human: this.live(humanKey) ?? 0, agent: this.live(agentKey) ?? 0 };
  }

  private hincr(key: string, field: string, by: number, ttlSecs: number) {
    let e = this.hashes.get(key);
    if (!e || e.exp <= this.now()) {
      e = { h: new Map(), exp: 0 };
      this.hashes.set(key, e);
    }
    e.h.set(field, (e.h.get(field) ?? 0) + by);
    e.exp = this.now() + ttlSecs * 1000;
  }

  async account(key: string, field: string, by: number, ttlSecs: number): Promise<void> {
    this.maybeSweep();
    this.hincr(key, field, by, ttlSecs);
  }

  async hgetall(key: string): Promise<Record<string, string>> {
    const e = this.hashes.get(key);
    if (!e || e.exp <= this.now()) return {};
    return Object.fromEntries([...e.h].map(([k, v]) => [k, String(v)]));
  }

  async put(key: string, value: string, ttlSecs: number) {
    this.maybeSweep();
    this.strings.set(key, { v: value, exp: this.now() + ttlSecs * 1000 });
  }

  async get(key: string) {
    const e = this.strings.get(key);
    if (!e || e.exp <= this.now()) return null;
    return e.v;
  }

  async claim(key: string, token: string, ttlSecs: number): Promise<boolean> {
    if ((await this.get(key)) !== null) return false;
    await this.put(key, token, ttlSecs);
    return true;
  }

  async release(key: string, token: string): Promise<void> {
    if ((await this.get(key)) === token) this.strings.delete(key);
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
