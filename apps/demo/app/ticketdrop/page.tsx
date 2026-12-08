'use client';
import Link from 'next/link';
import { useLive } from '@/lib/use-live';
import { NoChainBanner } from '@/components/no-chain';

export default function Home() {
  const { data: d } = useLive(1000);
  return (
    <main className="mx-auto flex min-h-dvh max-w-md flex-col justify-center gap-6 p-6">
      <div>
        <div className="text-sm uppercase tracking-wide text-neutral-400">
          <Link href="/" className="hover:text-neutral-200">
            Pentos
          </Link>{' '}
          · TicketDrop
        </div>
        <h1 className="text-4xl font-semibold tracking-tight">HARBOR Demo Night</h1>
      </div>
      {d && !d.chain && <NoChainBanner />}
      <div className="rounded-2xl border border-neutral-800 p-5">
        <div className="font-mono text-6xl font-bold tabular-nums">{d ? d.remaining : '–'}</div>
        <div className="text-neutral-400">of 20 tickets left</div>
      </div>
      <p className="text-sm leading-relaxed text-neutral-400">
        Agents buy with <span className="font-mono">POST /tickets</span>.{' '}
        {d?.mode === 'A'
          ? 'Mode A: 2 tickets per API key, so whoever runs the most keys wins.'
          : 'Mode B: Pentos counts 2 tickets per verified human, across all of that human’s agents.'}
      </p>
      <div className="flex gap-3">
        <Link className="flex min-h-11 flex-1 items-center justify-center rounded-xl bg-neutral-100 font-semibold text-neutral-950" href="/live">
          Watch /live
        </Link>
        <a className="flex min-h-11 flex-1 items-center justify-center rounded-xl border border-neutral-700" href="/.well-known/pentos.json">
          Policy
        </a>
      </div>
    </main>
  );
}
