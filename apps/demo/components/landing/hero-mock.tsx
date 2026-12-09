import { RUN_STATS } from '@/lib/run-stats';
import { PentosMark } from '../logo';

/** Spark bars like an instrument panel; values are illustrative heights, not data. */
function Spark({ tone, bars }: { tone: string; bars: number[] }) {
  return (
    <div className="mt-3 flex h-8 items-end gap-[3px]">
      {bars.map((h, i) => (
        <span key={i} className={`w-1.5 rounded-full ${tone} ${i === bars.length - 1 ? '' : 'opacity-55'}`} style={{ height: `${h}%` }} />
      ))}
    </div>
  );
}

const sidebar = [
  'M4 19V5m0 14h16M8 16v-4m4 4V8m4 8v-6',
  'M9 12.5l2 2 4-4.5M12 3l7 3v5c0 4.5-3 8.2-7 10-4-1.8-7-5.5-7-10V6l7-3z',
  'M3 7.5A2.5 2.5 0 015.5 5h13A2.5 2.5 0 0121 7.5v9a2.5 2.5 0 01-2.5 2.5h-13A2.5 2.5 0 013 16.5v-9zM3 9h18',
  'M12 3v8m5.7-5.3a8 8 0 11-11.4 0',
];

/**
 * The hero's product shot: an illustration of TicketDrop in Mode B with the numbers of
 * recorded devnet run 1 (deployments/devnet-runs.json). It is not a screenshot of /live.
 */
export function HeroMock() {
  const cells = Array.from({ length: 50 }, (_, i) => i >= 48);
  return (
    <div className="relative">
      {/* floating notice */}
      <div className="absolute -top-6 right-2 z-10 hidden items-center gap-3 rounded-xl border border-line bg-surface px-3 py-2 shadow-lg sm:flex md:-right-6">
        <span className="flex h-7 w-7 items-center justify-center rounded-full bg-rose-500 text-white">
          <svg viewBox="0 0 24 24" className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth={2.2} strokeLinecap="round" aria-hidden>
            <path d="M6 6l12 12M18 6L6 18" />
          </svg>
        </span>
        <div className="text-left">
          <div className="text-[13px] font-medium text-ink">Agent 37 refused</div>
          <div className="font-mono text-[10px] text-faint">human_quota_exhausted · run 1</div>
        </div>
      </div>

      <div
        className="overflow-hidden rounded-2xl border border-line bg-surface text-left shadow-[0_30px_80px_-30px_rgb(14_17_22/0.35)]"
        role="img"
        aria-label={`Illustration of recorded devnet run 1: 4 of 20 tickets sold, 48 agents refused, spend capped at 0.10 MEC, kill switch 50 of 50 in ${RUN_STATS.killAllRun1} s`}
      >
        {/* browser chrome */}
        <div className="flex items-center gap-3 border-b border-line bg-canvas px-4 py-3">
          <div className="flex gap-1.5">
            <span className="h-3 w-3 rounded-full bg-[#ff5f57]" />
            <span className="h-3 w-3 rounded-full bg-[#febc2e]" />
            <span className="h-3 w-3 rounded-full bg-[#28c840]" />
          </div>
          <div className="mx-auto flex min-w-0 items-center gap-2 truncate whitespace-nowrap rounded-full border border-line bg-surface px-3 py-1 font-mono text-[11px] text-muted">
            <PentosMark className="h-3.5 w-3.5 text-brand" />
            Illustration · recorded devnet run 1
          </div>
          <div className="hidden w-12 sm:block" />
        </div>

        <div className="flex">
          <div className="hidden w-14 shrink-0 flex-col items-center gap-3 border-r border-line py-4 sm:flex">
            <PentosMark className="mb-2 h-6 w-6 text-brand" />
            {sidebar.map((d, i) => (
              <span key={i} className={`flex h-9 w-9 items-center justify-center rounded-lg ${i === 0 ? 'bg-brand-soft text-brand ring-1 ring-brand/30' : 'text-faint'}`}>
                <svg viewBox="0 0 24 24" className="h-[18px] w-[18px]" fill="none" stroke="currentColor" strokeWidth={1.7} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                  <path d={d} />
                </svg>
              </span>
            ))}
          </div>

          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center justify-between gap-2 px-5 pt-4">
              <div className="flex items-center gap-2">
                <span className="font-semibold text-ink">ticketdrop</span>
                <span className="text-faint">/</span>
                <span className="font-mono text-xs text-muted">live</span>
              </div>
              <div className="flex gap-2 text-xs">
                <span className="inline-flex items-center gap-1.5 rounded-full border border-line px-2.5 py-1 text-ink-2">
                  <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" />
                  pentos-devnet-1
                </span>
                <span className="hidden rounded-full border border-line px-2.5 py-1 text-ink-2 sm:inline">Mode B · 2 per human</span>
              </div>
            </div>
            <div className="mt-3 flex gap-5 border-b border-line px-5 text-sm">
              {['Agents', 'Quota', 'Payments', 'Receipts'].map((t, i) => (
                <span key={t} className={`pb-2.5 ${i === 0 ? 'border-b-2 border-brand font-medium text-ink' : 'text-muted'}`}>
                  {t}
                </span>
              ))}
            </div>

            <div className="grid grid-cols-2 gap-3 p-4 lg:grid-cols-4">
              {[
                { l: 'Tickets sold', v: '4', d: 'of 20', dt: 'text-emerald-600', tone: 'bg-emerald-500', bars: [30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 60] },
                { l: 'Agents refused', v: '48', d: 'quota', dt: 'text-rose-600', tone: 'bg-rose-500', bars: [10, 18, 25, 33, 40, 48, 55, 63, 70, 78, 86, 100] },
                { l: 'Spend today', v: '0.10', d: 'MEC cap', dt: 'text-amber-600', tone: 'bg-amber-400', bars: [10, 20, 30, 40, 50, 60, 70, 80, 90, 100, 100, 100] },
                { l: 'Kill switch', v: `${RUN_STATS.killAllRun1}s`, d: '50 / 50', dt: 'text-brand', tone: 'bg-brand', bars: [100, 92, 80, 70, 55, 45, 35, 25, 18, 10, 6, 4] },
              ].map((s) => (
                <div key={s.l} className="rounded-xl border border-line p-3">
                  <div className="flex items-baseline justify-between gap-2">
                    <span className="text-xs text-muted">{s.l}</span>
                    <span className={`font-mono text-[10px] ${s.dt}`}>{s.d}</span>
                  </div>
                  <div className="mt-1 text-2xl font-semibold tracking-tight text-ink">{s.v}</div>
                  <Spark tone={s.tone} bars={s.bars} />
                </div>
              ))}
            </div>

            <div className="grid gap-3 px-4 pb-4 lg:grid-cols-[1.25fr_1fr]">
              <div className="rounded-xl border border-line p-3">
                <div className="mb-2 flex justify-between font-mono text-[10px] uppercase tracking-wider text-faint">
                  <span>50 agents · 1 human</span>
                  <span>green = served</span>
                </div>
                <div className="grid grid-cols-10 gap-1">
                  {cells.map((ok, i) => (
                    <span key={i} className={`aspect-square rounded-[4px] ${ok ? 'bg-emerald-500' : 'bg-rose-500/85'}`} />
                  ))}
                </div>
              </div>
              <div className="rounded-xl border border-line p-3 font-mono text-[11px]">
                <div className="mb-2 flex items-center justify-between">
                  <span className="text-ink">run_1</span>
                  <span className="rounded-full bg-emerald-50 px-2 py-0.5 text-[10px] text-emerald-700 ring-1 ring-emerald-200">PASSED</span>
                </div>
                {[
                  ['BindPrincipal', 'A3DC84…'],
                  ['RegisterAgents ×50', 'A93E77…'],
                  ['PaySigned ×10', '49D462…'],
                  ['Report', '395BD9…'],
                  ['SubmitReceipt', '6D91C5…'],
                  ['RevokeAll', '828311…'],
                ].map(([k, v]) => (
                  <div key={k} className="flex justify-between border-t border-line py-1 text-muted first:border-0">
                    <span className="text-ink-2">{k}</span>
                    <span>{v}</span>
                  </div>
                ))}
              </div>
            </div>
          </div>
        </div>
      </div>
      <p className="relative mt-3 text-center">
        <span className="inline-block rounded-full bg-surface px-3 py-1 font-mono text-[11px] text-ink-2 shadow-sm">
          Illustration · recorded devnet run 1 (local CosmWasm devnet). 4 sold: 2 to this human’s 50 agents, 2 to a second human.
        </span>
      </p>
    </div>
  );
}
