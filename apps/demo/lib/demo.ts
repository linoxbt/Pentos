/**
 * TicketDrop server state (spec 15). One event, 20 tickets.
 *
 *   Mode A: no Pentos. Limit 2 per X-Api-Key; a swarm with 50 keys takes everything.
 *   Mode B: withPentos. per_human 2/day and per_agent 2/day across all of a human's agents.
 *
 * Ticket counts and Mode A key limits live in the same store as the Pentos counters
 * (Redis / Upstash when configured), so they stay correct across instances. The /live
 * view (grid, feed, kill timer) is per process: run the demo as one Node server.
 */
import policyJson from '../policy.json';
import { createStore, pentosGuard, MemoryStore, type PentosGuard, type PentosStore, type StoreConfig } from '@pentos/gateway';
import type { Policy } from '@pentos/shared';

export const EVENT = { id: 'harbor-demo-night', name: 'HARBOR Demo Night', total: 20 } as const;
export const MODE_A_PER_KEY = 2;
const DAY = 86400;

export type Mode = 'A' | 'B';

export interface Attempt {
  /** api key (Mode A) or agent pubkey (Mode B) */
  who: string;
  ok: boolean;
  /** ok | sold_out | key_limit | pentos error code */
  reason: string;
  at: number;
}

export interface FeedItem {
  kind: 'pay' | 'revert' | 'revoke_all' | 'report' | 'receipt' | 'bind' | 'register' | 'note';
  text: string;
  tx?: string;
  at: number;
}

export interface KillTimer {
  owner?: string;
  tx?: string;
  /** ms when RevokeAll was broadcast (from the swarm or console) */
  startedAt: number;
  /** ms of the first refusal with revoked/epoch after startedAt */
  firstRefusalAt?: number;
  /** ms when every agent seen since the reset had been refused */
  allRefusedAt?: number;
  refused: string[];
}

interface State {
  mode: Mode;
  resetAt: number;
  cells: Map<string, number>;
  last: Map<string, Attempt>;
  feed: FeedItem[];
  sales: Array<{ who: string; at: number }>;
  kill?: KillTimer;
  guard?: PentosGuard;
  ready?: Promise<PentosGuard>;
  store?: Promise<PentosStore>;
}

const g = globalThis as unknown as { __ticketdrop?: State };
const state: State = (g.__ticketdrop ??= {
  mode: (process.env.DEMO_MODE === 'A' ? 'A' : 'B') as Mode,
  resetAt: Date.now(),
  cells: new Map(),
  last: new Map(),
  feed: [],
  sales: [],
});

/** policy.json, with DEMO_SERVICE_ID overriding service_id (one deployment per id). */
export function loadPolicy(): Policy {
  const policy = structuredClone(policyJson) as Policy;
  if (process.env.DEMO_SERVICE_ID) policy.service_id = process.env.DEMO_SERVICE_ID;
  return policy;
}

function storeConfig(): StoreConfig {
  if (process.env.UPSTASH_REDIS_REST_URL && process.env.UPSTASH_REDIS_REST_TOKEN) {
    return { url: process.env.UPSTASH_REDIS_REST_URL, token: process.env.UPSTASH_REDIS_REST_TOKEN };
  }
  if (process.env.REDIS_URL) return { url: process.env.REDIS_URL };
  return new MemoryStore();
}

export function store(): Promise<PentosStore> {
  return (state.store ??= createStore(storeConfig()));
}

function buildGuard(s: PentosStore): PentosGuard {
  const env = process.env;
  const operator = env.OPERATOR_MNEMONIC ? { mnemonic: env.OPERATOR_MNEMONIC, gasPrice: env.PENTOS_GAS_PRICE, prefix: env.PENTOS_PREFIX } : undefined;
  return pentosGuard({
    policy: loadPolicy(),
    chain: env.PENTOS_RPC ? { chainId: env.PENTOS_CHAIN_ID ?? '', rpc: env.PENTOS_RPC, ws: env.PENTOS_WS, rest: env.PENTOS_REST } : undefined,
    contract: env.PENTOS_CONTRACT,
    // one store for tickets and Pentos counters, so a reset clears both
    redis: s,
    operator,
    receipts: { epochSecs: Number(env.PENTOS_EPOCH_SECS ?? 600), auto: !!operator && env.DEMO_AUTO_RECEIPTS !== '0' },
    reports: {
      onReport: (r) =>
        pushFeed({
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

/** The Pentos guard, after its boot check (policy hash on-chain, epoch_secs). Retries on failure. */
export function ready(): Promise<PentosGuard> {
  return (state.ready ??= (async () => {
    const gd = buildGuard(await store());
    await gd.ready();
    state.guard = gd;
    return gd;
  })().catch((e: unknown) => {
    state.ready = undefined;
    throw e;
  }));
}

const soldKey = () => `ticketdrop:sold:${EVENT.id}`;
const keyKey = (apiKey: string) => `ticketdrop:key:${EVENT.id}:${apiKey}`;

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
  if (r.ok) {
    state.sales.push({ who, at: Date.now() });
    return { ok: true, sold: r.human };
  }
  return { ok: false, reason: r.which === 'agent' ? 'key_limit' : 'sold_out', sold: r.human };
}

export async function sold(): Promise<number> {
  const s = await store();
  return (await s.peek(soldKey(), soldKey())).human;
}

const REVOKED = new Set(['revoked', 'epoch', 'expired', 'principal_unbound']);

export function recordAttempt(who: string, ok: boolean, reason: string): void {
  const now = Date.now();
  if (!state.cells.has(who) && state.cells.size < 50) state.cells.set(who, state.cells.size);
  state.last.set(who, { who, ok, reason, at: now });
  const k = state.kill;
  if (k && !ok && REVOKED.has(reason) && now >= k.startedAt) {
    k.firstRefusalAt ??= now;
    if (!k.refused.includes(who)) k.refused.push(who);
    if (!k.allRefusedAt && [...state.cells.keys()].every((c) => k.refused.includes(c))) k.allRefusedAt = now;
  }
}

export function pushFeed(item: Omit<FeedItem, 'at'> & { at?: number }): void {
  state.feed.unshift({ at: Date.now(), ...item });
  state.feed.length = Math.min(state.feed.length, 100);
}

export function startKill(k: { owner?: string; tx?: string; startedAt?: number }): void {
  state.kill = { owner: k.owner, tx: k.tx, startedAt: k.startedAt ?? Date.now(), refused: [] };
  pushFeed({ kind: 'revoke_all', text: `RevokeAll${k.owner ? ` by ${k.owner.slice(0, 12)}…` : ''}`, tx: k.tx });
}

export function mode(): Mode {
  return state.mode;
}

export async function reset(next?: Mode): Promise<{ mode: Mode; quotaKeys: number }> {
  const s = await store();
  await s.deletePrefix(`ticketdrop:`);
  const id = loadPolicy().service_id;
  const quotaKeys = (await s.deletePrefix(`pentos:qh:${id}:`)) + (await s.deletePrefix(`pentos:qa:${id}:`));
  if (next) state.mode = next;
  state.resetAt = Date.now();
  state.cells.clear();
  state.last.clear();
  state.sales = [];
  state.kill = undefined;
  pushFeed({ kind: 'note', text: `Reset: 20 tickets, Mode ${state.mode}` });
  return { mode: state.mode, quotaKeys };
}

export interface LiveSnapshot {
  event: typeof EVENT;
  mode: Mode;
  sold: number;
  remaining: number;
  resetAt: number;
  cells: Array<{ who: string; ok: boolean; reason: string; at: number } | null>;
  counts: Record<string, number>;
  feed: FeedItem[];
  kill: (KillTimer & { firstMs?: number; allMs?: number; agents: number }) | null;
  explorerTx: string;
  serviceId: string;
  /** false when PENTOS_RPC / PENTOS_CONTRACT are unset: Mode B, reports and receipts are unavailable */
  chain: boolean;
}

export async function snapshot(): Promise<LiveSnapshot> {
  const n = await sold();
  const cells: LiveSnapshot['cells'] = Array.from({ length: 50 }, () => null);
  for (const [who, i] of state.cells) {
    const a = state.last.get(who);
    if (a) cells[i] = { who, ok: a.ok, reason: a.reason, at: a.at };
  }
  const counts: Record<string, number> = {};
  for (const a of state.last.values()) counts[a.reason] = (counts[a.reason] ?? 0) + 1;
  const k = state.kill;
  return {
    event: EVENT,
    mode: state.mode,
    sold: n,
    remaining: Math.max(0, EVENT.total - n),
    resetAt: state.resetAt,
    cells,
    counts,
    feed: state.feed.slice(0, 30),
    kill: k
      ? {
          ...k,
          firstMs: k.firstRefusalAt ? k.firstRefusalAt - k.startedAt : undefined,
          allMs: k.allRefusedAt ? k.allRefusedAt - k.startedAt : undefined,
          agents: state.cells.size,
        }
      : null,
    explorerTx: process.env.PENTOS_EXPLORER_TX_URL ?? '',
    serviceId: loadPolicy().service_id,
    chain: Boolean(process.env.PENTOS_RPC && process.env.PENTOS_CONTRACT),
  };
}

export function adminOk(req: Request): boolean {
  const token = process.env.DEMO_ADMIN_TOKEN;
  if (!token) return false;
  const got = req.headers.get('authorization') ?? '';
  return got === `Bearer ${token}`;
}

/** Tests only: use a prepared guard (fake chain) instead of building one from env. */
export function __useGuardForTests(gd: PentosGuard): void {
  state.guard = gd;
  state.ready = Promise.resolve(gd);
}
