/**
 * Headline numbers for the landing page, computed from the recorded devnet runs
 * (deployments/devnet-runs.json, bundled at build time) so the copy cannot drift
 * from the records when the runs are re-recorded.
 */
import runsFile from '../../../deployments/devnet-runs.json';

interface RunTimings {
  kill_first?: number;
  kill_all?: number;
}
const runs = (runsFile as { runs: Array<{ run: number; timings_ms: RunTimings }> }).runs;

const secs = (ms: number) => (ms / 1000).toFixed(2).replace(/0$/, '');
const range = (xs: number[]) => {
  const lo = secs(Math.min(...xs));
  const hi = secs(Math.max(...xs));
  return lo === hi ? lo : `${lo}–${hi}`;
};

const killAll = runs.map((r) => r.timings_ms.kill_all).filter((x): x is number => typeof x === 'number');
const killFirst = runs.map((r) => r.timings_ms.kill_first).filter((x): x is number => typeof x === 'number');

export const RUN_STATS = {
  runs: runs.length,
  /** RevokeAll broadcast until all 50 agents were refused, across the runs, e.g. "0.64–1.07" (seconds) */
  killAllRange: range(killAll),
  /** the same for run 1 alone (the hero illustration shows run 1) */
  killAllRun1: secs(runs[0]?.timings_ms.kill_all ?? 0),
  /** broadcast until the first refusal, across the runs */
  killFirstRange: range(killFirst),
};
