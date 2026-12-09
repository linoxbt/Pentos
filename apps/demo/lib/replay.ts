/**
 * "Recorded run" replay for /live when this deployment has no chain: run 1 of
 * deployments/devnet-runs.json (bundled at build time), turned into frames that the
 * live view renders. Totals and timings come from the record; which grid cell got
 * which outcome was not recorded, so placement is a fixed shuffle.
 */
import runsFile from '../../../deployments/devnet-runs.json';
import type { FeedItem, LiveCell, LiveSnapshot } from './live-types';

export interface RecordedRun {
  run: number;
  service_id: string;
  human: string;
  outcome: {
    modeA: { sold: number; results: Record<string, number> };
    modeB: { sold: number; results: Record<string, number>; teammate: string[] };
    pay: { results: Record<string, number>; spent_umec: string };
    report: { counted: boolean; reputation: string };
    receipt: { humans: number; total_units: number; my_units: number; proof_verified: boolean };
    kill: { refused: string; under_5s: boolean };
  };
  timings_ms: { modeA: number; modeB: number; pay: number; kill_first: number; kill_all: number };
  txs: Record<string, string | undefined>;
}

export const RECORDED = runsFile as unknown as { chain_id: string; contract: string; ran_at: string; runs: RecordedRun[] };
export const RUN1 = RECORDED.runs[0]!;

const AGENTS = 50;
const TOTAL = 20;

/** Timeline (ms from the start of the replay). Mode A/B are slowed down to be watchable; the kill runs in real time. */
export const T = {
  aStart: 800,
  aStep: 24, // 100 requests
  bReset: 4400,
  bStart: 5000,
  bStep: 28, // 50 requests
  mate: 6900,
  pay: 8000,
  report: 8800,
  receipt: 9600,
  kill: 10800,
} as const;

function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function shuffled<T>(xs: T[], seed: number): T[] {
  const r = mulberry32(seed);
  const a = [...xs];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(r() * (i + 1));
    [a[i], a[j]] = [a[j]!, a[i]!];
  }
  return a;
}

interface Plan {
  /** Mode A requests in arrival order: [cell, ok] */
  a: Array<[number, boolean]>;
  /** Mode B requests in arrival order: [cell, ok] */
  b: Array<[number, boolean]>;
  /** kill: cell -> ms after the broadcast */
  killAt: number[];
  end: number;
}

export function plan(run: RecordedRun = RUN1): Plan {
  const aOk = run.outcome.modeA.results.ok ?? TOTAL;
  const reqs = shuffled(
    Array.from({ length: AGENTS * 2 }, (_, i) => i % AGENTS),
    7,
  );
  const a = reqs.map((cell, i) => [cell, i < aOk] as [number, boolean]);
  const bOk = run.outcome.modeB.results.ok ?? 2;
  const b = shuffled(
    Array.from({ length: AGENTS }, (_, i) => i),
    11,
  ).map((cell, i) => [cell, i < bOk] as [number, boolean]);
  const first = run.timings_ms.kill_first;
  const all = run.timings_ms.kill_all;
  const order = shuffled(
    Array.from({ length: AGENTS }, (_, i) => i),
    23,
  );
  const killAt: number[] = Array.from({ length: AGENTS }, () => all);
  order.forEach((cell, rank) => (killAt[cell] = Math.round(first + ((all - first) * rank) / (AGENTS - 1))));
  return { a, b, killAt, end: T.kill + all + 1500 };
}

export interface ReplayFrame {
  snap: LiveSnapshot;
  caption: string;
  done: boolean;
  end: number;
}

const secs = (ms: number) => `${(ms / 1000).toFixed(2)} s`;

export function replayFrame(t: number, run: RecordedRun = RUN1, p: Plan = plan(run)): ReplayFrame {
  const cells: Array<LiveCell | null> = Array.from({ length: AGENTS }, () => null);
  let sold = 0;
  let mode: 'A' | 'B' = 'A';
  const tx = run.txs;
  const feed: FeedItem[] = [
    { kind: 'bind', text: 'BindPrincipal (the human binds an ME ID)', tx: tx.bind, at: 0 },
    { kind: 'register', text: 'RegisterAgents x50 (one tx)', tx: tx.register_agents, at: 200 },
    { kind: 'note', text: 'Reset: 20 tickets, Mode A', at: T.aStart - 200 },
  ];
  let caption = 'One human, 50 agent keys registered in one transaction.';

  if (t >= T.aStart) {
    caption = `Mode A, no Pentos: 50 API keys × 2 requests. Recorded: all ${run.outcome.modeA.sold} tickets gone in ${secs(run.timings_ms.modeA)}.`;
    const n = Math.min(p.a.length, Math.floor((t - T.aStart) / T.aStep) + 1);
    const bought = new Set<number>();
    for (let i = 0; i < n; i++) {
      const [cell, ok] = p.a[i]!;
      if (ok) {
        sold++;
        bought.add(cell);
      }
      const at = T.aStart + i * T.aStep;
      cells[cell] = bought.has(cell) ? { who: `key:${cell + 1}`, ok: true, reason: 'ok', at } : { who: `key:${cell + 1}`, ok: false, reason: 'sold_out', at };
    }
  }
  if (t >= T.bReset) {
    mode = 'B';
    sold = 0;
    cells.fill(null);
    feed.push({ kind: 'note', text: 'Reset: 20 tickets, Mode B', at: T.bReset });
    caption = 'Mode B, Pentos: the same human’s 50 agents, one request each. The gateway counts 2 per human.';
  }
  if (t >= T.bStart) {
    const n = Math.min(p.b.length, Math.floor((t - T.bStart) / T.bStep) + 1);
    for (let i = 0; i < n; i++) {
      const [cell, ok] = p.b[i]!;
      if (ok) sold++;
      cells[cell] = { who: `agent ${cell + 1}`, ok, reason: ok ? 'ok' : 'human_quota_exhausted', at: T.bStart + i * T.bStep };
    }
    if (n === p.b.length) caption = `Mode B: ${run.outcome.modeB.results.ok} sold, ${run.outcome.modeB.results.human_quota_exhausted} refused human_quota_exhausted (recorded in ${secs(run.timings_ms.modeB)}).`;
  }
  if (t >= T.mate) {
    const m = run.outcome.modeB.teammate;
    sold += m.filter((x) => x === 'ok').length;
    feed.push({ kind: 'note', text: `A second human's agent: ${m.join(', ')}`, at: T.mate });
    caption = `Another verified human still gets their own 2: ${run.outcome.modeB.sold} tickets sold of ${TOTAL}.`;
  }
  if (t >= T.pay) {
    const r = run.outcome.pay.results;
    feed.push({ kind: 'pay', text: `50 agents pay 0.01 MEC at once: ${r.ok} land under the 0.1 MEC cap`, tx: tx.pay, at: T.pay });
    feed.push({ kind: 'revert', text: `${r.HumanCapExceeded} pays reverted: HumanCapExceeded`, at: T.pay + 1 });
    caption = 'Payments: one daily cap for the human, across all 50 agents, enforced by the contract.';
  }
  if (t >= T.report) {
    feed.push({ kind: 'report', text: `Report: 3 × scope_denied, reputation ${run.outcome.report.reputation}`, tx: tx.report, at: T.report });
    caption = 'An agent reads outside its scope three times: the service files a Report on-chain.';
  }
  if (t >= T.receipt) {
    const r = run.outcome.receipt;
    feed.push({ kind: 'receipt', text: `Receipt: ${r.humans} humans, ${r.total_units} units; the human's proof (${r.my_units}) verifies`, tx: tx.receipt, at: T.receipt });
    caption = 'Epoch receipt: a Merkle root on-chain; the human checks their own usage against it.';
  }
  let kill: LiveSnapshot['kill'] = null;
  if (t >= T.kill) {
    const since = t - T.kill;
    const all = run.timings_ms.kill_all;
    let refused = 0;
    for (let c = 0; c < AGENTS; c++) {
      if (since >= p.killAt[c]!) {
        refused++;
        cells[c] = { who: `agent ${c + 1}`, ok: false, reason: 'epoch', at: T.kill + p.killAt[c]! };
      }
    }
    const done = since >= all;
    kill = {
      source: 'swarm',
      tx: tx.revoke_all,
      elapsedMs: Math.min(since, all),
      firstMs: since >= run.timings_ms.kill_first ? run.timings_ms.kill_first : undefined,
      allMs: done ? all : undefined,
      refused,
      agents: AGENTS,
      done,
    };
    feed.push({ kind: 'revoke_all', text: 'RevokeAll: the human hits the kill switch', tx: tx.revoke_all, at: T.kill });
    caption = done ? `Kill switch: all 50 agents refused ${secs(all)} after the broadcast (real time, as recorded).` : 'Kill switch: RevokeAll broadcast; gateways refuse every agent as the event arrives.';
  }

  const counts: Record<string, number> = {};
  for (const c of cells) if (c) counts[c.reason] = (counts[c.reason] ?? 0) + 1;
  const snap: LiveSnapshot = {
    event: { id: 'harbor-demo-night', name: 'HARBOR Demo Night', total: TOTAL },
    mode,
    sold,
    remaining: Math.max(0, TOTAL - sold),
    resetAt: 0,
    cells,
    counts,
    feed: feed.sort((x, y) => y.at - x.at),
    kill,
    explorerTx: '',
    serviceId: run.service_id,
    chain: false,
    configured: false,
    active: true,
  };
  return { snap, caption, done: t >= p.end, end: p.end };
}
