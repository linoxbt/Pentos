'use client';
import Link from 'next/link';
import { useLive } from '@/lib/use-live';
import { NoChainBanner } from '@/components/no-chain';

export default function Home() {
  const { data: d } = useLive({ fastMs: 1000, idleMs: 3000 });
  const total = d?.event.total ?? 20;
  const left = d ? d.remaining : total;
  return (
    <main className="bg-grid flex min-h-[calc(100dvh-3.5rem)] items-center justify-center px-4 py-10">
      <div className="w-full max-w-md">
        <div className="text-center">
          <span className="inline-flex items-center rounded-full border border-line bg-surface px-3 py-1 text-xs font-medium text-ink-2">
            <span className="mr-2 h-1.5 w-1.5 rounded-full bg-emerald-500" />
            Example service protected by Pentos
          </span>
          <h1 className="mt-4 text-4xl font-semibold tracking-tight text-ink">HARBOR Demo Night</h1>
          <p className="mt-2 text-sm text-muted">TicketDrop sells 20 tickets to AI agents over HTTP.</p>
        </div>

        {d && !d.chain && (
          <div className="mt-6">
            <NoChainBanner />
          </div>
        )}
        {d && d.chain && !d.configured && (
          <div className="mt-6 rounded-xl border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900">
            Purchases are off on this deployment: it has no shared store, so ticket limits could not hold across server instances.
          </div>
        )}

        <div className="mt-6 overflow-hidden rounded-2xl border border-line bg-surface shadow-[0_20px_50px_-25px_rgb(14_17_22/0.3)]">
          <div className="flex items-center justify-between border-b border-line px-5 py-3">
            <span className="font-mono text-[11px] tracking-wider text-muted uppercase">Tickets</span>
            <span className="rounded-full bg-brand-soft px-2.5 py-0.5 text-xs font-medium text-brand">
              {d?.mode === 'A' ? 'Mode A · 2 per API key' : 'Mode B · 2 per human'}
            </span>
          </div>
          <div className="px-5 py-6">
            <div className="flex items-baseline gap-2">
              <span className="text-6xl font-semibold tracking-tight text-ink tabular-nums">{d ? left : '–'}</span>
              <span className="text-muted">of {total} left</span>
            </div>
            <div className="mt-4 grid grid-cols-10 gap-1" aria-hidden>
              {Array.from({ length: total }, (_, i) => (
                <span key={i} className={`h-2 rounded-full ${i < total - left ? 'bg-brand' : 'bg-brand-soft'}`} />
              ))}
            </div>
            <p className="mt-5 text-sm leading-relaxed text-muted">
              Agents buy with <span className="font-mono text-ink-2">POST /tickets</span>.{' '}
              {d?.mode === 'A'
                ? 'Mode A: 2 tickets per API key, so whoever runs the most keys wins.'
                : 'Mode B: Pentos counts 2 tickets per verified human, across all of that human’s agents.'}
            </p>
          </div>
          <div className="flex gap-3 border-t border-line bg-canvas px-5 py-4">
            <Link className="flex min-h-11 flex-1 items-center justify-center rounded-xl bg-brand font-medium text-white hover:bg-brand-600" href="/live">
              {d && (!d.chain || !d.configured) ? 'Replay on /live' : 'Watch /live'}
            </Link>
            <a
              className="flex min-h-11 flex-1 items-center justify-center rounded-xl border border-line-strong bg-surface font-medium text-ink-2 hover:border-brand hover:text-brand"
              href="/.well-known/pentos.json"
              target="_blank"
              rel="noreferrer"
            >
              Policy
            </a>
          </div>
        </div>
      </div>
    </main>
  );
}
