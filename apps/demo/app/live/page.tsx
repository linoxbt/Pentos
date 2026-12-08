'use client';
import { useEffect, useState } from 'react';
import type { FeedItem, LiveSnapshot } from '@/lib/demo';
import { useLive } from '@/lib/use-live';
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
};

function explorer(tx: string, base: string) {
  return base ? `${base}${tx}` : null;
}

function Cell({ c, i }: { c: LiveSnapshot['cells'][number]; i: number }) {
  const [flash, setFlash] = useState(false);
  const at = c?.at;
  useEffect(() => {
    if (!at) return;
    setFlash(true);
    const t = setTimeout(() => setFlash(false), 250);
    return () => clearTimeout(t);
  }, [at]);
  const color = !c ? 'bg-neutral-900 ring-neutral-800' : c.ok ? 'bg-green-500/80 ring-green-400' : 'bg-red-600/80 ring-red-500';
  const label = c ? `${c.who.replace(/^key:/, 'key ').slice(0, 18)}… ${REASON_TEXT[c.reason] ?? c.reason}` : `agent ${i + 1}: idle`;
  return (
    <div
      title={label}
      data-testid="cell"
      data-state={!c ? 'idle' : c.ok ? 'ok' : 'refused'}
      data-reason={c?.reason ?? ''}
      className={`relative aspect-square rounded-md ring-1 ring-inset transition-transform ${color} ${flash ? 'scale-110' : ''}`}
    >
      <span className="absolute inset-0 flex items-center justify-center font-mono text-[10px] text-white/70">{i + 1}</span>
    </div>
  );
}

function FeedRow({ f, base }: { f: FeedItem; base: string }) {
  const tone =
    f.kind === 'pay' ? 'text-green-400' : f.kind === 'revert' ? 'text-red-400' : f.kind === 'revoke_all' || f.kind === 'report' ? 'text-amber-300' : 'text-neutral-300';
  const link = f.tx ? explorer(f.tx, base) : null;
  return (
    <li className="flex items-start justify-between gap-3 border-b border-neutral-900 py-1.5 text-sm">
      <span className={tone}>{f.text}</span>
      {f.tx &&
        (link ? (
          <a className="shrink-0 font-mono text-xs text-neutral-400 underline" href={link} target="_blank" rel="noreferrer">
            {f.tx.slice(0, 8)}
          </a>
        ) : (
          <span className="shrink-0 font-mono text-xs text-neutral-500">{f.tx.slice(0, 8)}</span>
        ))}
    </li>
  );
}

function KillTimer({ k }: { k: NonNullable<LiveSnapshot['kill']> }) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (k.allRefusedAt) return;
    const t = setInterval(() => setNow(Date.now()), 50);
    return () => clearInterval(t);
  }, [k.allRefusedAt]);
  const ms = k.allMs ?? now - k.startedAt;
  const done = k.allMs !== undefined;
  return (
    <div className={`rounded-2xl border p-4 ${done ? 'border-green-500/40' : 'border-red-600/60'}`} data-testid="kill-timer">
      <div className="text-xs uppercase tracking-wide text-neutral-400">Kill switch</div>
      <div className={`font-mono text-5xl font-semibold tabular-nums ${done ? 'text-green-400' : 'text-red-400'}`}>{(ms / 1000).toFixed(2)} s</div>
      <div className="mt-1 text-sm text-neutral-400">
        {done
          ? `all ${k.refused.length} agents refused`
          : `${k.refused.length} of ${k.agents} agents refused${k.firstMs !== undefined ? `, first after ${(k.firstMs / 1000).toFixed(2)} s` : ''}`}
      </div>
    </div>
  );
}

export default function Live() {
  const { data: d, error } = useLive();
  const counts = d ? Object.entries(d.counts).sort((a, b) => b[1] - a[1]) : [];
  return (
    <main className="grid min-h-[calc(100dvh-3rem)] grid-cols-1 gap-6 p-6 lg:grid-cols-[1fr_1.3fr_1fr]">
      <section className="flex flex-col justify-between rounded-3xl border border-neutral-800 p-6">
        <div>
          <div className="text-sm uppercase tracking-wide text-neutral-400">TicketDrop · {d?.event.name ?? 'HARBOR Demo Night'}</div>
          <div className="mt-2 inline-flex rounded-full bg-neutral-800 px-3 py-1 text-sm" data-testid="mode">
            {d ? (d.mode === 'A' ? 'Mode A · 2 per API key' : 'Mode B · Pentos, 2 per human') : '…'}
          </div>
          {d && !d.chain && (
            <div className="mt-4">
              <NoChainBanner />
            </div>
          )}
        </div>
        <div className="py-10">
          <div className="font-mono text-[120px] leading-none font-bold tabular-nums" data-testid="sold">
            {d?.sold ?? '–'}
          </div>
          <div className="mt-2 text-xl text-neutral-400">of {d?.event.total ?? 20} tickets sold</div>
          <div className="mt-6 h-3 w-full overflow-hidden rounded-full bg-neutral-900">
            <div className={`h-full ${d && d.remaining === 0 ? 'bg-red-500' : 'bg-neutral-100'}`} style={{ width: `${d ? (d.sold / d.event.total) * 100 : 0}%` }} />
          </div>
        </div>
        <ul className="space-y-1 text-sm text-neutral-400">
          {counts.map(([r, n]) => (
            <li key={r} className="flex justify-between">
              <span>{REASON_TEXT[r] ?? r}</span>
              <span className="font-mono tabular-nums text-neutral-200">{n}</span>
            </li>
          ))}
        </ul>
      </section>

      <section className="rounded-3xl border border-neutral-800 p-6">
        <div className="mb-4 flex items-baseline justify-between">
          <h2 className="text-sm uppercase tracking-wide text-neutral-400">50 agents</h2>
          <span className="text-xs text-neutral-500">green = allowed · red = refused (hover for the reason)</span>
        </div>
        <div className="grid grid-cols-10 gap-2" data-testid="grid">
          {(d?.cells ?? Array.from({ length: 50 }, () => null)).map((c, i) => (
            <Cell key={i} c={c} i={i} />
          ))}
        </div>
        {error && <p className="mt-4 text-sm text-red-400">{error}</p>}
      </section>

      <section className="flex flex-col gap-4">
        {d?.kill ? (
          <KillTimer k={d.kill} />
        ) : (
          <div className="rounded-2xl border border-neutral-800 p-4 text-sm text-neutral-500">Kill switch timer starts when RevokeAll is broadcast.</div>
        )}
        <div className="flex-1 rounded-3xl border border-neutral-800 p-4">
          <h2 className="mb-2 text-sm uppercase tracking-wide text-neutral-400">On-chain</h2>
          <ul data-testid="feed">
            {d?.feed.map((f, i) => <FeedRow key={`${f.at}:${i}`} f={f} base={d.explorerTx} />)}
          </ul>
        </div>
        <div className="text-xs text-neutral-600">service {d?.serviceId}</div>
      </section>
    </main>
  );
}
