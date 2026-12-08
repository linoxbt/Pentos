'use client';
import { useEffect, useState } from 'react';
import type { LiveSnapshot } from './demo';

export function useLive(everyMs = 400): { data: LiveSnapshot | null; error: string | null } {
  const [data, setData] = useState<LiveSnapshot | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let stop = false;
    let t: ReturnType<typeof setTimeout>;
    const tick = async () => {
      try {
        const r = await fetch('/api/live', { cache: 'no-store' });
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        if (!stop) {
          setData(await r.json());
          setError(null);
        }
      } catch (e) {
        if (!stop) setError((e as Error).message);
      }
      if (!stop) t = setTimeout(tick, everyMs);
    };
    void tick();
    return () => {
      stop = true;
      clearTimeout(t);
    };
  }, [everyMs]);
  return { data, error };
}
