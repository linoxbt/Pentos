'use client';
import { useEffect, useRef, useState } from 'react';
import type { FeedItem, LiveCell, LiveKill, LiveSnapshot } from '@/lib/live-types';
import { explorerTxUrl } from '@/lib/explorer';
import { useLive } from '@/lib/use-live';
import { plan, RECORDED, replayFrame, RUN1 } from '@/lib/replay';
import { NoChainBanner } from '@/components/no-chain';

const REASON_TEXT: Record<string, string> = {
  ok: 'bought a ticket',
  active: 'valid',
  sold_out: 'sold out',
  key_limit: '2 per API key reached',
  human_quota_exhausted: "human's shared quota used up",
  agent_quota_exhausted: "agent's own quota used up",
  scope_denied: 'outside its scopes',
  revoked: 'revoked',
  epoch: 'killed by RevokeAll',
  expired: 'expired',
  principal_unbound: 'human not bound',
  low_reputation: 'reputation too low',
  replayed: 'replayed request',
};
const reasonText = (r: string) => REASON_TEXT[r] ?? r.replace(/_/g, ' ');
const whoText = (c: LiveCell) => (c.who.startsWith('key:') ? `API key ${c.who.slice(4, 14)}` : c.who.length > 20 ? `agent ${c.who.slice(0, 10)}…` : c.who);

function Cell({ c, i, selected, onSelect }: { c: LiveCell | null; i: number; selected: boolean; onSelect: (i: number) => void }) {
  const [flash, setFlash] = useState(false);
  const at = c?.at;
  useEffect(() => {
    if (!at) return;
    setFlash(true);
    const t = setTimeout(() => setFlash(false), 250);
    return () => clearTimeout(t);
  }, [at]);
  const color = !c ? 'bg-canvas ring-line' : c.ok ? 'bg-emerald-500 ring-emerald-600' : 'bg-rose-500 ring-rose-600';
  const label = c ? `Agent ${i + 1}: ${c.ok ? 'allowed' : 'refused'}, ${reasonText(c.reason)}` : `Agent ${i + 1}: idle`;
  return (
    <button
      type="button"
      title={label}
      aria-label={label}
      aria-pressed={selected}
      onClick={() => onSelect(i)}
      onFocus={() => onSelect(i)}
      data-testid="cell"
      data-state={!c ? 'idle' : c.ok ? 'ok' : 'refused'}
      data-reason={c?.reason ?? ''}
      className={`relative aspect-square rounded-md ring-1 ring-inset transition-transform focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand ${color} ${flash ? 'scale-110' : ''} ${selected ? 'outline-2 outline-offset-2 outline-ink' : ''}`}
    >
      <span className={`absolute inset-0 flex items-center justify-center font-mono text-[10px] ${c ? 'text-white' : 'text-muted'}`}>{i + 1}</span>
    </button>
  );
}

function FeedRow({ f, base }: { f: FeedItem; base: string }) {
  const tone =
    f.kind === 'pay' ? 'text-emerald-700' : f.kind === 'revert' ? 'text-rose-700' : f.kind === 'revoke_all' || f.kind === 'report' ? 'text-amber-800' : 'text-ink-2';
  const link = f.tx ? explorerTxUrl(base, f.tx) : null;
  return (
    <li className="flex items-start justify-between gap-3 border-b border-line py-1.5 text-sm">
      <span className={tone}>{f.text}</span>
      {f.tx &&
        (link ? (
          <a className="shrink-0 font-mono text-xs text-muted underline" href={link} target="_blank" rel="noreferrer">
            {f.tx.slice(0, 8)}
          </a>
        ) : (
          <span className="shrink-0 font-mono text-xs text-muted">{f.tx.slice(0, 8)}</span>
        ))}
    </li>
  );
}

const SOURCE: Record<LiveKill['source'], string> = {
  swarm: 'from the RevokeAll broadcast',
  chain_event: 'from the RevokeAll event on-chain',
  first_refusal: 'from the first refusal (broadcast time not reported)',
};

/** Elapsed comes from the server; between polls it advances on this page's own monotonic clock. */
function KillTimer({ k }: { k: LiveKill }) {
  const got = useRef({ ms: k.elapsedMs, at: 0 });
  const [, setTick] = useState(0);
  useEffect(() => {
    got.current = { ms: k.elapsedMs, at: performance.now() };
  }, [k.elapsedMs]);
  useEffect(() => {
    if (k.done) return;
    const t = setInterval(() => setTick((x) => x + 1), 50);
    return () => clearInterval(t);
  }, [k.done]);
  const ms = k.done ? k.elapsedMs : got.current.at ? got.current.ms + (performance.now() - got.current.at) : k.elapsedMs;
  return (
    <div className={`rounded-2xl border bg-surface p-4 shadow-sm ${k.done ? 'border-emerald-300' : 'border-rose-300'}`} data-testid="kill-timer">
      <div className="flex items-baseline justify-between gap-2">
        <span className="text-xs text-muted">Kill switch</span>
        <span className={`font-mono text-[10px] ${k.done ? 'text-emerald-700' : 'text-rose-700'}`}>{k.done ? 'all refused' : 'propagating'}</span>
      </div>
      <div className={`mt-1 font-mono text-3xl font-semibold tabular-nums ${k.done ? 'text-emerald-700' : 'text-rose-700'}`}>{(ms / 1000).toFixed(2)} s</div>
      <div className="mt-1 text-xs text-muted">
        {k.done
          ? `all ${k.refused} agents refused`
          : `${k.refused} of ${k.agents} agents refused${k.firstMs !== undefined ? `, first after ${(k.firstMs / 1000).toFixed(2)} s` : ''}`}
      </div>
      <div className="mt-0.5 text-[11px] text-muted">Timed {SOURCE[k.source]}.</div>
    </div>
  );
}

function Stat({ label, value, note, tone, children }: { label: string; value: React.ReactNode; note: string; tone: string; children?: React.ReactNode }) {
  return (
    <div className="rounded-2xl border border-line bg-surface p-4 shadow-sm">
      <div className="flex items-baseline justify-between gap-2">
        <span className="text-xs text-muted">{label}</span>
        <span className={`font-mono text-[10px] ${tone}`}>{note}</span>
      </div>
      <div className="mt-1 text-3xl font-semibold tracking-tight text-ink tabular-nums">{value}</div>
      {children}
    </div>
  );
}

/** Drives the recorded-run replay with requestAnimationFrame. */
function useReplay(): { frame: ReturnType<typeof replayFrame> | null; start: () => void; stop: () => void } {
  const [frame, setFrame] = useState<ReturnType<typeof replayFrame> | null>(null);
  const raf = useRef<number | null>(null);
  const stop = () => {
    if (raf.current !== null) cancelAnimationFrame(raf.current);
    raf.current = null;
    setFrame(null);
  };
  const start = () => {
    if (raf.current !== null) cancelAnimationFrame(raf.current);
    const p = plan(RUN1);
    const t0 = performance.now();
    const step = () => {
      const f = replayFrame(performance.now() - t0, RUN1, p);
      setFrame(f);
      raf.current = f.done ? null : requestAnimationFrame(step);
    };
    step();
  };
  useEffect(() => () => {
    if (raf.current !== null) cancelAnimationFrame(raf.current);
  }, []);
  return { frame, start, stop };
}

export default function Live() {
  const { data: live, error } = useLive();
  const replay = useReplay();
  const [selected, setSelected] = useState<number | null>(null);
  const replaying = replay.frame !== null;
  const d: LiveSnapshot | null = replay.frame?.snap ?? live;
  const counts = d ? Object.entries(d.counts).sort((a, b) => b[1] - a[1]) : [];
  const refused = d ? d.cells.filter((c) => c && !c.ok).length : 0;
  const served = d ? d.cells.filter((c) => c && c.ok).length : 0;
  const offline = !!live && (!live.chain || !live.configured);
  // nothing has happened on this deployment yet: offer the recorded run instead of an empty grid
  const idle = !!live && !offline && live.sold === 0 && live.cells.every((c) => c === null);
  const sel = selected !== null && d ? d.cells[selected] : null;
  return (
    <main className="bg-grid min-h-[calc(100dvh-3.5rem)]">
      <div className="mx-auto max-w-7xl px-4 py-6 sm:px-6">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <div className="font-mono text-[11px] tracking-wider text-muted uppercase">TicketDrop · {replaying ? 'recorded run' : 'live'}</div>
            <h1 className="text-2xl font-semibold tracking-tight text-ink">{d?.event.name ?? 'HARBOR Demo Night'}</h1>
          </div>
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <span className="inline-flex items-center gap-1.5 rounded-full border border-line bg-surface px-3 py-1 text-ink-2">
              <span className={`h-1.5 w-1.5 rounded-full ${replaying ? 'bg-brand' : live?.chain ? 'bg-emerald-500' : 'bg-amber-500'}`} />
              {replaying ? `replay · ${RECORDED.chain_id}` : live?.chain ? 'chain connected' : 'no chain'}
            </span>
            <span className="rounded-full bg-brand-soft px-3 py-1 font-medium text-brand" data-testid="mode">
              {d ? (d.mode === 'A' ? 'Mode A · 2 per API key' : 'Mode B · Pentos, 2 per human') : '…'}
            </span>
          </div>
        </div>

        {replaying ? (
          <div className="mt-4 rounded-xl border border-brand/30 bg-brand-soft p-3 text-sm text-ink-2" data-testid="replay-banner" role="status">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <strong className="text-brand">Replay of a recorded devnet run, not live.</strong>
              <span className="flex gap-2">
                <button type="button" className="rounded-lg border border-brand/40 bg-surface px-3 py-1 text-xs font-medium text-brand hover:border-brand" onClick={replay.start}>
                  Restart
                </button>
                <button type="button" className="rounded-lg border border-line-strong bg-surface px-3 py-1 text-xs font-medium text-ink-2" onClick={replay.stop}>
                  Back to live view
                </button>
              </span>
            </div>
            <p className="mt-1 text-xs text-muted">
              Run {RUN1.run} on {RECORDED.chain_id} ({RECORDED.ran_at.slice(0, 10)}), from deployments/devnet-runs.json. Totals and timings are recorded; which cell got which
              outcome is illustrative.
            </p>
            <p className="mt-2 text-ink" data-testid="replay-caption">
              {replay.frame!.caption}
            </p>
          </div>
        ) : (
          (offline || idle) && (
            <div className="mt-4 grid max-w-3xl gap-3">
              {offline &&
                (!live.chain ? (
                  <NoChainBanner />
                ) : (
                  <div className="rounded-xl border border-amber-200 bg-amber-50 p-3 text-sm text-amber-800">Live runs are off on this deployment: it has no shared store.</div>
                ))}
              <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-line bg-surface p-3 text-sm shadow-sm">
                <span className="text-ink-2">
                  Watch run {RUN1.run} from the devnet records: Mode A sweep, Mode B 2 ok / 48 refused, kill switch in {(RUN1.timings_ms.kill_all / 1000).toFixed(2)} s.
                </span>
                <button type="button" onClick={replay.start} className="min-h-10 rounded-xl bg-brand px-4 text-sm font-medium text-white hover:bg-brand-600" data-testid="replay-start">
                  Replay recorded run
                </button>
              </div>
            </div>
          )
        )}

        <div className="mt-5 grid grid-cols-2 gap-3 lg:grid-cols-4">
          <Stat label="Tickets sold" value={<span data-testid="sold">{d?.sold ?? '–'}</span>} note={`of ${d?.event.total ?? 20}`} tone="text-emerald-700">
            <div className="mt-3 h-1.5 w-full overflow-hidden rounded-full bg-brand-soft">
              <div className={`h-full ${d && d.remaining === 0 ? 'bg-rose-500' : 'bg-brand'}`} style={{ width: `${d ? (d.sold / d.event.total) * 100 : 0}%` }} />
            </div>
          </Stat>
          <Stat label="Agents served" value={served} note="allowed" tone="text-emerald-700" />
          <Stat label="Agents refused" value={refused} note="refused" tone="text-rose-700" />
          {d?.kill ? (
            <KillTimer k={d.kill} />
          ) : (
            <Stat label="Kill switch" value="–" note="armed" tone="text-brand">
              <div className="mt-1 text-xs text-muted">Starts when RevokeAll is broadcast.</div>
            </Stat>
          )}
        </div>

        <div className="mt-3 grid gap-3 lg:grid-cols-[1.6fr_1fr]">
          <section className="rounded-2xl border border-line bg-surface p-5 shadow-sm">
            <div className="mb-4 flex flex-wrap items-baseline justify-between gap-2">
              <h2 className="font-mono text-[11px] tracking-wider text-muted uppercase">50 agents · 1 human</h2>
              <span className="text-xs text-muted">green = allowed · red = refused · select a cell for the reason</span>
            </div>
            <div className="grid grid-cols-10 gap-1.5 sm:gap-2" data-testid="grid">
              {(d?.cells ?? Array.from({ length: 50 }, () => null)).map((c, i) => (
                <Cell key={i} c={c} i={i} selected={selected === i} onSelect={setSelected} />
              ))}
            </div>
            <p className="mt-3 min-h-5 text-sm text-ink-2" aria-live="polite" data-testid="cell-detail">
              {selected === null
                ? 'Select or tab to a cell to see why it was allowed or refused.'
                : sel
                  ? `Agent ${selected + 1} (${whoText(sel)}): ${sel.ok ? 'allowed' : 'refused'}, ${reasonText(sel.reason)}${sel.ok ? '' : ` (${sel.reason})`}`
                  : `Agent ${selected + 1}: no request yet`}
            </p>
            {error && !replaying && <p className="mt-2 text-sm text-rose-700">Live view unavailable: {error}. Retrying…</p>}
            {counts.length > 0 && (
              <ul className="mt-4 grid gap-x-6 gap-y-1 border-t border-line pt-4 text-sm text-muted sm:grid-cols-2" aria-label="Outcomes">
                {counts.map(([r, n]) => (
                  <li key={r} className="flex justify-between">
                    <span>{reasonText(r)}</span>
                    <span className="font-mono tabular-nums text-ink-2">{n}</span>
                  </li>
                ))}
              </ul>
            )}
          </section>

          <section className="flex flex-col rounded-2xl border border-line bg-surface p-5 shadow-sm">
            <div className="mb-3 flex items-baseline justify-between">
              <h2 className="font-mono text-[11px] tracking-wider text-muted uppercase">On-chain</h2>
              <span className="font-mono text-[10px] text-muted">service {d?.serviceId}</span>
            </div>
            <ul data-testid="feed" className="flex-1">
              {d?.feed.map((f, i) => <FeedRow key={`${f.at}:${i}`} f={f} base={d.explorerTx} />)}
            </ul>
            {d && d.feed.length === 0 && <p className="text-sm text-muted">Contract events appear here as agents bind, pay, report and get revoked.</p>}
          </section>
        </div>
      </div>
    </main>
  );
}
