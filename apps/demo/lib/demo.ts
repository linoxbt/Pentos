/**
 * TicketDrop server state (spec 15). One event, 20 tickets.
 *
 *   Mode A: no Pentos. Limit 2 per X-Api-Key; a swarm with 50 keys takes everything.
 *   Mode B: withPentos. per_human 2/day and per_agent 2/day across all of a human's agents.
 *
 * Every piece of demo state (mode, reset time, the run's allowlist, ticket counters,
 * the /live grid, feed and kill timer) lives in the PentosStore: Redis or Upstash when
 * configured, so all server instances agree. Only the guard object (registry cache,
 * websocket) and a short snapshot cache are per process.
 *
 * Without Redis/Upstash the store is in-memory and per process. That is fine for
 * `next dev`, the tests and the scripts (one process), but not on Netlify or any
 * production server: there the mutating routes answer 503 demo_not_configured
 * (see storeProblem) unless DEMO_ALLOW_MEMORY_STORE=1 says it is one process.
 */
import { minFeeFromEnv } from '@pentos/shared';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import policyJson from '../policy.json';
import {
  CometEventSource,
  createStore,
  MemoryStore,
  pentosGuard,
  policyHash,
  validatePolicy,
  type ChainEvent,
  type EventSource,
  type PentosGuard,
  type PentosStore,
  type StoreConfig,
} from '@pentos/gateway';
import type { Discovery, Policy } from '@pentos/shared';
import type { FeedItem, LiveCell, LiveKill, LiveSnapshot, Mode } from './live-types';

export type { FeedItem, LiveCell, LiveKill, LiveSnapshot, Mode } from './live-types';

export const EVENT = { id: 'harbor-demo-night', name: 'HARBOR Demo Night', total: 20 } as const;
export const MODE_A_PER_KEY = 2;
/** cells on the /live grid */
export const GRID = 50;
const DAY = 86400;
/** live-view keys (cells, feed, kill timer) expire after a day */
const LIVE_TTL = DAY;
const RUN_TTL = 30 * DAY;
const FEED_KEEP = 30;
const ALLOW_MAX = 200;
/** refusal codes that mean "killed": RevokeAgent (revoked) or RevokeAll (epoch) */
export const KILL_CODES = new Set(['revoked', 'epoch']);

// ---------------------------------------------------------------- process-local (not demo state)

interface Proc {
  guard?: PentosGuard;
  ready?: Promise<PentosGuard>;
  store?: Promise<PentosStore>;
  /** a guard installed by tests (no chain env needed) */
  override?: boolean;
  /** last snapshot read from the store, reused while the store's version is unchanged */
  cache?: { ver: number; sold: number; base: Base; at: number };
}
const g = globalThis as unknown as { __ticketdropProc?: Proc };
const proc: Proc = (g.__ticketdropProc ??= {});

/** policy.json, with DEMO_SERVICE_ID overriding service_id (one deployment per id). */
export function loadPolicy(): Policy {
  const policy = structuredClone(policyJson) as Policy;
  if (process.env.DEMO_SERVICE_ID) policy.service_id = process.env.DEMO_SERVICE_ID;
  return policy;
}

export function sharedStoreConfigured(env: Record<string, string | undefined> = process.env): boolean {
  return Boolean((env.UPSTASH_REDIS_REST_URL && env.UPSTASH_REDIS_REST_TOKEN) || env.REDIS_URL);
}

/**
 * Why this deployment must not sell tickets, or null. Without Redis/Upstash the store
 * is per process; on Netlify (several function instances) or any production server
 * that would split the demo across instances, so refuse instead of pretending.
 */
export function storeProblem(env: Record<string, string | undefined> = process.env): string | null {
  if (sharedStoreConfigured(env) || env.DEMO_ALLOW_MEMORY_STORE === '1') return null;
  if (env.NETLIFY || env.NODE_ENV === 'production') {
    return 'This deployment has no shared store, so the live demo is off: set UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN (or REDIS_URL). For a single local server, DEMO_ALLOW_MEMORY_STORE=1 allows the in-memory store. A recorded devnet run can be replayed on /live.';
  }
  return null;
}

/** 503 for mutating demo routes when the store is per instance; null when fine. */
export function notConfiguredResponse(): Response | null {
  const p = storeProblem();
  return p ? Response.json({ error: 'demo_not_configured', message: p }, { status: 503, headers: { 'cache-control': 'no-store' } }) : null;
}

export function chainConfigured(env: Record<string, string | undefined> = process.env): boolean {
  return Boolean(env.PENTOS_RPC && env.PENTOS_CONTRACT);
}

function storeConfig(): StoreConfig {
  if (process.env.UPSTASH_REDIS_REST_URL && process.env.UPSTASH_REDIS_REST_TOKEN) {
    return { url: process.env.UPSTASH_REDIS_REST_URL, token: process.env.UPSTASH_REDIS_REST_TOKEN };
  }
  if (process.env.REDIS_URL) return { url: process.env.REDIS_URL };
  return new MemoryStore();
}

export function store(): Promise<PentosStore> {
  return (proc.store ??= createStore(storeConfig()).catch((e: unknown) => {
    proc.store = undefined;
    throw e;
  }));
}

/** Tests: run against a given store (e.g. one shared by two simulated instances). */
export function __useStoreForTests(s: PentosStore): void {
  proc.store = Promise.resolve(s);
  proc.cache = undefined;
}

const attr = (e: ChainEvent, k: string) => e.attributes.find((a) => a.key === k)?.value;

/** wasm-revoke_all for our contract starts the /live kill timer (the gateway still gets every event). */
export function onChainEvents(evs: readonly ChainEvent[], contract: string): void {
  for (const e of evs) {
    if (e.type !== 'wasm-revoke_all' || attr(e, '_contract_address') !== contract) continue;
    void startKill({ owner: attr(e, 'owner'), source: 'chain_event' }).catch((err: Error) => console.error('[ticketdrop] kill timer:', err.message));
  }
}

/** The gateway's websocket source, with a tap that sees RevokeAll as it lands. */
function tappedSource(ws: string, contract: string): EventSource {
  const inner = new CometEventSource(ws, contract, { log: console });
  return {
    start(h) {
      inner.start({
        onEvents: (evs) => {
          h.onEvents(evs);
          onChainEvents(evs, contract);
        },
        onUp: () => h.onUp(),
        onDown: (reason) => h.onDown(reason),
      });
    },
    stop() {
      inner.stop();
    },
  };
}

function buildGuard(s: PentosStore): PentosGuard {
  const env = process.env;
  const operator = env.OPERATOR_MNEMONIC ? { mnemonic: env.OPERATOR_MNEMONIC, gasPrice: env.PENTOS_GAS_PRICE, prefix: env.PENTOS_PREFIX, minFee: minFeeFromEnv(env) } : undefined;
  return pentosGuard({
    policy: loadPolicy(),
    chain: env.PENTOS_RPC ? { chainId: env.PENTOS_CHAIN_ID ?? '', rpc: env.PENTOS_RPC, ws: env.PENTOS_WS, rest: env.PENTOS_REST } : undefined,
    contract: env.PENTOS_CONTRACT,
    // one store for tickets and Pentos counters, so a reset clears both
    redis: s,
    operator,
    watch: env.PENTOS_WS && env.PENTOS_CONTRACT ? tappedSource(env.PENTOS_WS, env.PENTOS_CONTRACT) : undefined,
    receipts: { epochSecs: Number(env.PENTOS_EPOCH_SECS ?? 600), auto: !!operator && env.DEMO_AUTO_RECEIPTS !== '0' },
    reports: {
      onReport: (r) =>
        void pushFeed({
          kind: 'report',
          text: `Report: agent ${r.agent.slice(0, 10)}… ${r.reason}${r.counted ? ', reputation -100' : ' (already counted today)'}`,
          tx: r.txHash,
        }),
    },
    docsUrl: env.DEMO_DOCS_URL,
    unsafeSkipBootCheck: env.DEMO_SKIP_BOOT_CHECK === '1',
    logger: console,
  });
}

/** True when a guard can exist here: chain env set, or a test guard installed. */
export function guardAvailable(): boolean {
  return proc.override === true || chainConfigured();
}

/** The Pentos guard, after its boot check (policy hash on-chain, epoch_secs). Retries on failure. */
export function ready(): Promise<PentosGuard> {
  return (proc.ready ??= (async () => {
    const gd = buildGuard(await store());
    await gd.ready();
    proc.guard = gd;
    return gd;
  })().catch((e: unknown) => {
    proc.ready = undefined;
    throw e;
  }));
}

/**
 * GET /.well-known/pentos.json. From the booted guard when there is one (it knows the
 * gateway pubkey registered on-chain); otherwise built from the policy alone, so a
 * deployment without a chain still publishes what it would enforce.
 */
export async function discovery(): Promise<Discovery> {
  if (proc.guard) return proc.guard.discovery();
  if (chainConfigured()) {
    try {
      const gd = await Promise.race([ready(), new Promise<never>((_, rej) => setTimeout(() => rej(new Error('boot timeout')), 4000))]);
      return gd.discovery();
    } catch {
      // fall through: the policy is still worth publishing
    }
  }
  const policy = validatePolicy(loadPolicy());
  return {
    pentos: '1',
    service_id: policy.service_id,
    chain_id: process.env.PENTOS_CHAIN_ID ?? '',
    contract: process.env.PENTOS_CONTRACT ?? '',
    policy_hash: policyHash(policy),
    policy,
    gateway_pubkey: '',
  };
}

// ---------------------------------------------------------------- store keys and helpers

interface RunState {
  id: string;
  resetAt: number;
  mode: Mode;
  /** Mode A API keys and Mode B agent pubkeys the swarm announced for this run (grid allowlist) */
  apiKeys: string[];
  agents: string[];
}

interface KillState {
  id: string;
  run: string;
  owner?: string;
  principal?: string;
  tx?: string;
  startedAt: number;
  source: LiveKill['source'];
}

const K = {
  run: 'tdstate:run',
  kill: 'tdstate:kill',
  ver: 'tdstate:ver',
  feedSeq: 'tdfeed:seq',
  feedSlot: (n: number) => `tdfeed:s:${n % FEED_KEEP}`,
  owner: (address: string) => `tdowner:${address}`,
  cellN: (run: string) => `tdcell:${run}:n`,
  cellOf: (run: string, who: string) => `tdcell:${run}:w:${who}`,
  cellClaim: (run: string, who: string) => `tdcell:${run}:c:${who}`,
  cell: (run: string, i: number) => `tdcell:${run}:i:${i}`,
  perPrincipal: (run: string, p: string) => `tdcell:${run}:p:${p}`,
  killRefused: (id: string, who: string) => `tdkill:${id}:r:${who}`,
  killN: (id: string) => `tdkill:${id}:n`,
  killFirst: (id: string) => `tdkill:${id}:first`,
  killAll: (id: string) => `tdkill:${id}:all`,
  killAuto: (run: string, p: string) => `tdkill:auto:${run}:${p}`,
};

const rid = () => randomBytes(6).toString('hex');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const PRINCIPAL_RE = /^[0-9a-f]{8}$/;

/** Atomic INCRBY through the quota script (the store has no plain INCR). Returns the new value. */
async function incr(s: PentosStore, key: string, ttlSecs: number, by = 1): Promise<number> {
  const r = await s.consume({ humanKey: key, agentKey: `${key}:_`, cost: by, humanLimit: Number.MAX_SAFE_INTEGER, agentLimit: 0, ttlSecs });
  return r.human;
}
const counter = async (s: PentosStore, key: string) => (await s.peek(key, key)).human;

function parse<T>(raw: string | null): T | null {
  if (raw == null) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

const defaultMode = (): Mode => (process.env.DEMO_MODE === 'A' ? 'A' : 'B');

async function runState(s: PentosStore): Promise<RunState> {
  return parse<RunState>(await s.get(K.run)) ?? { id: '0', resetAt: 0, mode: defaultMode(), apiKeys: [], agents: [] };
}

/** Every change to the live view bumps this, so instances know their cached snapshot is stale. */
const bump = (s: PentosStore) => incr(s, K.ver, RUN_TTL);

const soldKey = () => `ticketdrop:sold:${EVENT.id}`;
const keyKey = (apiKey: string) => `ticketdrop:key:${EVENT.id}:${apiKey}`;

// ---------------------------------------------------------------- tickets

/** Atomically take one ticket; Mode A also enforces 2 per API key in the same script. */
export async function takeTicket(who: string, perKeyLimit: number): Promise<{ ok: true; sold: number } | { ok: false; reason: 'sold_out' | 'key_limit'; sold: number }> {
  const s = await store();
  const r = await s.consume({
    humanKey: soldKey(),
    agentKey: keyKey(who),
    cost: 1,
    humanLimit: EVENT.total,
    agentLimit: perKeyLimit,
    ttlSecs: 7 * DAY,
  });
  if (r.ok) return { ok: true, sold: r.human };
  return { ok: false, reason: r.which === 'agent' ? 'key_limit' : 'sold_out', sold: r.human };
}

export async function sold(): Promise<number> {
  const s = await store();
  return counter(s, soldKey());
}

export async function mode(): Promise<Mode> {
  return (await runState(await store())).mode;
}

// ---------------------------------------------------------------- grid

export interface AttemptMeta {
  /** did_hash prefix the gateway reported: present only once the signature verified and the agent is registered */
  principal?: string | null;
  /** owner address, when the guard let the request through */
  owner?: string;
}

/**
 * Should this attempt appear on the /live grid? Only agents whose signature the
 * gateway verified against a registered key, or keys the swarm listed at reset.
 */
export function gridAdmits(run: Pick<RunState, 'apiKeys' | 'agents'>, who: string, meta: AttemptMeta = {}): boolean {
  if (meta.principal && PRINCIPAL_RE.test(meta.principal)) return true;
  if (who.startsWith('key:')) return run.apiKeys.includes(who.slice(4));
  return run.agents.includes(who);
}

async function cellIndex(s: PentosStore, run: string, who: string, principal?: string): Promise<number | null> {
  const known = await s.get(K.cellOf(run, who));
  if (known !== null) return Number(known) >= 0 ? Number(known) : null;
  if (!(await s.claimNonce(K.cellClaim(run, who), LIVE_TTL))) {
    // a concurrent request (maybe on another instance) is assigning this cell
    for (let i = 0; i < 10; i++) {
      await sleep(15);
      const k = await s.get(K.cellOf(run, who));
      if (k !== null) return Number(k) >= 0 ? Number(k) : null;
    }
    return null;
  }
  const n = await incr(s, K.cellN(run), LIVE_TTL);
  if (n > GRID) {
    await s.put(K.cellOf(run, who), '-1', LIVE_TTL);
    return null;
  }
  await s.put(K.cellOf(run, who), String(n - 1), LIVE_TTL);
  if (principal) await incr(s, K.perPrincipal(run, principal), LIVE_TTL);
  return n - 1;
}

type StoredCell = LiveCell & { p?: string };

/** Record one request's outcome for /live. Never throws (the request it describes already happened). */
export async function recordAttempt(who: string, ok: boolean, reason: string, meta: AttemptMeta = {}): Promise<void> {
  try {
    const s = await store();
    const run = await runState(s);
    if (!gridAdmits(run, who, meta)) return;
    const principal = meta.principal && PRINCIPAL_RE.test(meta.principal) ? meta.principal : undefined;
    const now = Date.now();
    if (meta.owner && principal) await s.put(K.owner(meta.owner), principal, LIVE_TTL);
    const idx = await cellIndex(s, run.id, who, principal);
    if (idx === null) return;
    const prev = !ok && KILL_CODES.has(reason) ? parse<StoredCell>(await s.get(K.cell(run.id, idx))) : null;
    const cell: StoredCell = { who, ok, reason, at: now, ...(principal ? { p: principal } : {}) };
    await s.put(K.cell(run.id, idx), JSON.stringify(cell), LIVE_TTL);
    if (!ok && KILL_CODES.has(reason) && principal) await noteKilled(s, run, who, principal, now, prev);
    await bump(s);
  } catch (e) {
    console.error('[ticketdrop] recordAttempt:', (e as Error).message);
  }
}

// ---------------------------------------------------------------- kill timer

async function getKill(s: PentosStore, run: RunState): Promise<KillState | null> {
  const k = parse<KillState>(await s.get(K.kill));
  return k && k.run === run.id ? k : null;
}
const putKill = (s: PentosStore, k: KillState) => s.put(K.kill, JSON.stringify(k), LIVE_TTL);

/** A killed agent of `principal` was refused: count it, and start the timer if nothing reported the RevokeAll. */
async function noteKilled(s: PentosStore, run: RunState, who: string, principal: string, now: number, prev: StoredCell | null): Promise<void> {
  let kill = await getKill(s, run);
  if (!kill) {
    // No swarm event and no websocket event (yet): an agent that was serving in this run is now
    // refused as revoked, so RevokeAll (or RevokeAgent) has landed. Time from this first refusal.
    if (!prev || (!prev.ok && KILL_CODES.has(prev.reason))) return;
    if (await s.claimNonce(K.killAuto(run.id, principal), LIVE_TTL)) {
      kill = { id: rid(), run: run.id, principal, startedAt: now, source: 'first_refusal' };
      await putKill(s, kill);
      await pushFeed({ kind: 'revoke_all', text: `Agents of ${principal}… refused as revoked` });
    } else {
      kill = await getKill(s, run);
      if (!kill) return;
    }
  }
  if (!kill.principal) {
    kill = { ...kill, principal };
    await putKill(s, kill);
  }
  if (kill.principal !== principal || now < kill.startedAt) return;
  if (!(await s.claimNonce(K.killRefused(kill.id, who), LIVE_TTL))) return;
  const n = await incr(s, K.killN(kill.id), LIVE_TTL);
  if (n === 1 && (await s.claimNonce(`${K.killFirst(kill.id)}:claim`, LIVE_TTL))) await s.put(K.killFirst(kill.id), String(now), LIVE_TTL);
  const total = await counter(s, K.perPrincipal(run.id, principal));
  if (n >= total && (await s.claimNonce(`${K.killAll(kill.id)}:claim`, LIVE_TTL))) await s.put(K.killAll(kill.id), String(now), LIVE_TTL);
}

export interface KillReport {
  owner?: string;
  tx?: string;
  /** ms since the RevokeAll broadcast, measured by the sender: no clock comparison between machines */
  agoMs?: number;
  /** wall-clock ms of the broadcast; used only when close to this server's clock */
  startedAt?: number;
  source?: LiveKill['source'];
}

/**
 * Start the /live kill timer: the swarm reports its RevokeAll broadcast, the gateway's
 * websocket sees wasm-revoke_all. Both arrive for one RevokeAll; they merge into one
 * timer that starts at the earliest report.
 */
export async function startKill(k: KillReport): Promise<void> {
  const s = await store();
  const run = await runState(s);
  const now = Date.now();
  let startedAt = now;
  if (typeof k.agoMs === 'number' && Number.isFinite(k.agoMs) && k.agoMs >= 0 && k.agoMs < 10 * 60_000) startedAt = now - k.agoMs;
  else if (typeof k.startedAt === 'number' && Math.abs(now - k.startedAt) < 60_000) startedAt = Math.min(now, k.startedAt);
  const owner = typeof k.owner === 'string' && k.owner.length <= 128 ? k.owner : undefined;
  const tx = typeof k.tx === 'string' ? k.tx.slice(0, 80) : undefined;
  const principal = owner ? ((await s.get(K.owner(owner))) ?? undefined) : undefined;
  const source = k.source ?? 'swarm';

  const cur = await getKill(s, run);
  const same =
    cur &&
    Math.abs(now - cur.startedAt) < 60_000 &&
    (!cur.owner || !owner || cur.owner === owner) &&
    (!cur.principal || !principal || cur.principal === principal);
  if (cur && same) {
    await putKill(s, {
      ...cur,
      owner: cur.owner ?? owner,
      principal: cur.principal ?? principal,
      tx: cur.tx ?? tx,
      startedAt: Math.min(cur.startedAt, startedAt),
      source: startedAt < cur.startedAt ? source : cur.source,
    });
    await bump(s);
    return;
  }
  await putKill(s, { id: rid(), run: run.id, owner, principal, tx, startedAt, source });
  await pushFeed({ kind: 'revoke_all', text: `RevokeAll${owner ? ` by ${owner.slice(0, 12)}…` : ''}`, tx });
}

// ---------------------------------------------------------------- feed

export async function pushFeed(item: Omit<FeedItem, 'at'> & { at?: number }): Promise<void> {
  try {
    const s = await store();
    const seq = await incr(s, K.feedSeq, RUN_TTL);
    const row = { seq, kind: item.kind, text: item.text.slice(0, 200), tx: item.tx?.slice(0, 80), at: item.at ?? Date.now() };
    await s.put(K.feedSlot(seq), JSON.stringify(row), LIVE_TTL);
    await bump(s);
  } catch (e) {
    console.error('[ticketdrop] pushFeed:', (e as Error).message);
  }
}

// ---------------------------------------------------------------- reset

export interface ResetOptions {
  mode?: Mode;
  /** Mode A API keys the swarm will use (grid allowlist) */
  apiKeys?: unknown;
  /** Mode B agent pubkeys the swarm will use (grid allowlist; verified agents show regardless) */
  agents?: unknown;
}

const cleanList = (x: unknown, re: RegExp): string[] =>
  Array.isArray(x) ? [...new Set(x.filter((v): v is string => typeof v === 'string' && re.test(v)).map((v) => v.toLowerCase()))].slice(0, ALLOW_MAX) : [];

export async function reset(o: ResetOptions = {}): Promise<{ mode: Mode; quotaKeys: number; allowlist: { apiKeys: number; agents: number } }> {
  const s = await store();
  const cur = await runState(s);
  await s.deletePrefix(`ticketdrop:`);
  const id = loadPolicy().service_id;
  const quotaKeys = (await s.deletePrefix(`pentos:qh:${id}:`)) + (await s.deletePrefix(`pentos:qa:${id}:`));
  await s.deletePrefix('tdcell:');
  await s.deletePrefix('tdkill:');
  await s.deletePrefix(K.kill);
  // API keys keep their case: the grid compares them as sent
  const apiKeys = Array.isArray(o.apiKeys)
    ? [...new Set(o.apiKeys.filter((v): v is string => typeof v === 'string' && /^[\x21-\x7e]{1,128}$/.test(v)))].slice(0, ALLOW_MAX)
    : [];
  const run: RunState = { id: rid(), resetAt: Date.now(), mode: o.mode ?? cur.mode, apiKeys, agents: cleanList(o.agents, /^0[23][0-9a-fA-F]{64}$/) };
  await s.put(K.run, JSON.stringify(run), RUN_TTL);
  proc.cache = undefined;
  await pushFeed({ kind: 'note', text: `Reset: 20 tickets, Mode ${run.mode}` });
  return { mode: run.mode, quotaKeys, allowlist: { apiKeys: run.apiKeys.length, agents: run.agents.length } };
}

// ---------------------------------------------------------------- snapshot

interface Base {
  run: RunState;
  cells: Array<StoredCell | null>;
  feed: FeedItem[];
  kill: (KillState & { firstAt?: number; allAt?: number; refused: number; agents: number }) | null;
}

async function readBase(s: PentosStore): Promise<Base> {
  const run = await runState(s);
  const n = Math.min(GRID, await counter(s, K.cellN(run.id)));
  const cells: Base['cells'] = Array.from({ length: GRID }, () => null);
  const raw = await Promise.all(Array.from({ length: n }, (_, i) => s.get(K.cell(run.id, i))));
  raw.forEach((r, i) => (cells[i] = parse<StoredCell>(r)));
  const seq = await counter(s, K.feedSeq);
  const seqs = Array.from({ length: Math.min(FEED_KEEP, seq) }, (_, i) => seq - i);
  const rows = await Promise.all(seqs.map((q) => s.get(K.feedSlot(q))));
  const feed: FeedItem[] = [];
  rows.forEach((r, i) => {
    const row = parse<FeedItem & { seq: number }>(r);
    if (row && row.seq === seqs[i]) feed.push({ kind: row.kind, text: row.text, tx: row.tx, at: row.at });
  });
  const k = await getKill(s, run);
  let kill: Base['kill'] = null;
  if (k) {
    const [first, all, refused, agents] = await Promise.all([
      s.get(K.killFirst(k.id)),
      s.get(K.killAll(k.id)),
      counter(s, K.killN(k.id)),
      k.principal ? counter(s, K.perPrincipal(run.id, k.principal)) : Promise.resolve(cells.filter(Boolean).length),
    ]);
    kill = { ...k, firstAt: first ? Number(first) : undefined, allAt: all ? Number(all) : undefined, refused, agents };
  }
  return { run, cells, feed, kill };
}

/** /api/live: everything comes from the store; only elapsed times use this server's clock. */
export async function snapshot(now = Date.now()): Promise<LiveSnapshot> {
  const s = await store();
  const { human: ver, agent: soldN } = await s.peek(K.ver, soldKey());
  let base: Base;
  const c = proc.cache;
  if (c && c.ver === ver && c.sold === soldN && now - c.at < 10_000) base = c.base;
  else {
    base = await readBase(s);
    proc.cache = { ver, sold: soldN, base, at: now };
  }
  const cells: LiveSnapshot['cells'] = base.cells.map((x) => (x ? { who: x.who, ok: x.ok, reason: x.reason, at: x.at } : null));
  const counts: Record<string, number> = {};
  for (const x of cells) if (x) counts[x.reason] = (counts[x.reason] ?? 0) + 1;
  const k = base.kill;
  let kill: LiveKill | null = null;
  if (k) {
    const done = k.allAt !== undefined;
    kill = {
      owner: k.owner,
      principal: k.principal,
      tx: k.tx,
      source: k.source,
      elapsedMs: Math.max(0, (done ? k.allAt! : now) - k.startedAt),
      firstMs: k.firstAt !== undefined ? Math.max(0, k.firstAt - k.startedAt) : undefined,
      allMs: done ? Math.max(0, k.allAt! - k.startedAt) : undefined,
      refused: k.refused,
      agents: k.agents,
      done,
    };
  }
  const lastAt = Math.max(base.run.resetAt, ...cells.map((x) => x?.at ?? 0), base.feed[0]?.at ?? 0);
  return {
    event: EVENT,
    mode: base.run.mode,
    sold: soldN,
    remaining: Math.max(0, EVENT.total - soldN),
    resetAt: base.run.resetAt,
    cells,
    counts,
    feed: base.feed,
    kill,
    explorerTx: process.env.PENTOS_EXPLORER_TX_URL ?? '',
    serviceId: loadPolicy().service_id,
    chain: chainConfigured(),
    configured: storeProblem() === null,
    active: now - lastAt < 6000 || (!!kill && !kill.done && kill.elapsedMs < 60_000),
  };
}

// ---------------------------------------------------------------- admin

/** Constant-time string comparison (both sides hashed first, so lengths match). */
export function safeEqual(a: string, b: string): boolean {
  const h = (x: string) => createHash('sha256').update(x, 'utf8').digest();
  return timingSafeEqual(h(a), h(b));
}

export function adminOk(req: Request): boolean {
  const token = process.env.DEMO_ADMIN_TOKEN;
  if (!token) return false;
  return safeEqual(req.headers.get('authorization') ?? '', `Bearer ${token}`);
}

/** Tests only: use a prepared guard (fake chain) instead of building one from env. */
export function __useGuardForTests(gd: PentosGuard): void {
  proc.guard = gd;
  proc.ready = Promise.resolve(gd);
  proc.override = true;
}
