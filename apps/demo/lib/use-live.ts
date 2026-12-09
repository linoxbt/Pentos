'use client';
import { useEffect, useState } from 'react';
import type { LiveSnapshot } from './live-types';

export interface PollOptions {
  /** while a run is active (the server says so) */
  fastMs?: number;
  /** when nothing is happening */
  idleMs?: number;
  /** longest wait after repeated errors */
  maxBackoffMs?: number;
}

/** Next delay: fast during a run, slow when idle, exponential backoff on errors (capped). */
export function nextDelay(o: Required<PollOptions>, s: { active: boolean; errors: number }): number {
  if (s.errors > 0) return Math.min(o.maxBackoffMs, 1000 * 2 ** (s.errors - 1));
  return s.active ? o.fastMs : o.idleMs;
}

/**
 * Poll /api/live. Pauses while the tab is hidden, polls fast only while the server
 * reports an active run, and backs off on errors.
 */
export function useLive(opts: PollOptions = {}): { data: LiveSnapshot | null; error: string | null } {
  const o: Required<PollOptions> = { fastMs: opts.fastMs ?? 400, idleMs: opts.idleMs ?? 2000, maxBackoffMs: opts.maxBackoffMs ?? 10_000 };
  const [data, setData] = useState<LiveSnapshot | null>(null);
  const [error, setError] = useState<string | null>(null);
  const { fastMs, idleMs, maxBackoffMs } = o;
  useEffect(() => {
    const cfg = { fastMs, idleMs, maxBackoffMs };
    let stop = false;
    let t: ReturnType<typeof setTimeout> | undefined;
    let inflight = false;
    const st = { active: true, errors: 0 };
    const schedule = () => {
      clearTimeout(t);
      if (!stop && !document.hidden) t = setTimeout(tick, nextDelay(cfg, st));
    };
    const tick = async () => {
      if (stop || inflight || document.hidden) return;
      inflight = true;
      try {
        const r = await fetch('/api/live', { cache: 'no-store' });
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        const snap = (await r.json()) as LiveSnapshot;
        st.active = snap.active;
        st.errors = 0;
        if (!stop) {
          setData(snap);
          setError(null);
        }
      } catch (e) {
        st.errors++;
        if (!stop) setError((e as Error).message);
      } finally {
        inflight = false;
      }
      schedule();
    };
    const onVisible = () => {
      if (document.hidden) clearTimeout(t);
      else void tick();
    };
    document.addEventListener('visibilitychange', onVisible);
    void tick();
    return () => {
      stop = true;
      clearTimeout(t);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [fastMs, idleMs, maxBackoffMs]);
  return { data, error };
}
