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
  const color = !c ? 'bg-canvas ring-line' : c.ok ? 'bg-emerald-500 ring-emerald-600' : 'bg-rose-500 ring-rose-600';
  const label = c ? `${c.who.replace(/^key:/, 'key ').slice(0, 18)}… ${REASON_TEXT[c.reason] ?? c.reason}` : `agent ${i + 1}: idle`;
  return (
    <div
      title={label}
      data-testid="cell"
      data-state={!c ? 'idle' : c.ok ? 'ok' : 'refused'}
      data-reason={c?.reason ?? ''}
      className={`relative aspect-square rounded-md ring-1 ring-inset transition-transform ${color} ${flash ? 'scale-110' : ''}`}
    >
      <span className={`absolute inset-0 flex items-center justify-center font-mono text-[10px] ${c ? "text-white/80" : "text-faint"}`}>{i + 1}</span>
    </div>
  );
}

function FeedRow({ f, base }: { f: FeedItem; base: string }) {
  const tone =
    f.kind === 'pay' ? 'text-emerald-600' : f.kind === 'revert' ? 'text-rose-600' : f.kind === 'revoke_all' || f.kind === 'report' ? 'text-amber-700' : 'text-ink-2';
  const link = f.tx ? explorer(f.tx, base) : null;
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
    <div className={`rounded-2xl border bg-surface p-4 shadow-sm ${done ? 'border-emerald-300' : 'border-rose-300'}`} data-testid="kill-timer">
      <div className="flex items-baseline justify-between gap-2">
        <span className="text-xs text-muted">Kill switch</span>
        <span className={`font-mono text-[10px] ${done ? 'text-emerald-600' : 'text-rose-600'}`}>{done ? 'all refused' : 'propagating'}</span>
      </div>
      <div className={`mt-1 font-mono text-3xl font-semibold tabular-nums ${done ? 'text-emerald-600' : 'text-rose-600'}`}>{(ms / 1000).toFixed(2)} s</div>
      <div className="mt-1 text-xs text-muted">
        {done
          ? `all ${k.refused.length} agents refused`
          : `${k.refused.length} of ${k.agents} agents refused${k.firstMs !== undefined ? `, first after ${(k.firstMs / 1000).toFixed(2)} s` : ''}`}
      </div>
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

export default function Live() {
  const { data: d, error } = useLive();
  const counts = d ? Object.entries(d.counts).sort((a, b) => b[1] - a[1]) : [];
  const refused = d ? d.cells.filter((c) => c && !c.ok).length : 0;
  const served = d ? d.cells.filter((c) => c && c.ok).length : 0;
  return (
    <main className="bg-grid min-h-[calc(100dvh-3.5rem)]">
      <div className="mx-auto max-w-7xl px-4 py-6 sm:px-6">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <div className="font-mono text-[11px] tracking-wider text-muted uppercase">TicketDrop · live</div>
            <h1 className="text-2xl font-semibold tracking-tight text-ink">{d?.event.name ?? 'HARBOR Demo Night'}</h1>
          </div>
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <span className="inline-flex items-center gap-1.5 rounded-full border border-line bg-surface px-3 py-1 text-ink-2">
              <span className={`h-1.5 w-1.5 rounded-full ${d?.chain ? 'bg-emerald-500' : 'bg-amber-500'}`} />
              {d?.chain ? 'chain connected' : 'no chain'}
            </span>
            <span className="rounded-full bg-brand-soft px-3 py-1 font-medium text-brand" data-testid="mode">
              {d ? (d.mode === 'A' ? 'Mode A · 2 per API key' : 'Mode B · Pentos, 2 per human') : '…'}
            </span>
          </div>
        </div>

        {d && !d.chain && (
          <div className="mt-4 max-w-3xl">
            <NoChainBanner />
          </div>
        )}

        <div className="mt-5 grid grid-cols-2 gap-3 lg:grid-cols-4">
          <Stat label="Tickets sold" value={<span data-testid="sold">{d?.sold ?? '–'}</span>} note={`of ${d?.event.total ?? 20}`} tone="text-emerald-600">
            <div className="mt-3 h-1.5 w-full overflow-hidden rounded-full bg-brand-soft">
              <div className={`h-full ${d && d.remaining === 0 ? 'bg-rose-500' : 'bg-brand'}`} style={{ width: `${d ? (d.sold / d.event.total) * 100 : 0}%` }} />
            </div>
          </Stat>
          <Stat label="Agents served" value={served} note="allowed" tone="text-emerald-600" />
          <Stat label="Agents refused" value={refused} note="refused" tone="text-rose-600" />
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
              <span className="text-xs text-muted">green = allowed · red = refused (hover for the reason)</span>
            </div>
            <div className="grid grid-cols-10 gap-1.5 sm:gap-2" data-testid="grid">
              {(d?.cells ?? Array.from({ length: 50 }, () => null)).map((c, i) => (
                <Cell key={i} c={c} i={i} />
              ))}
            </div>
            {error && <p className="mt-4 text-sm text-rose-600">{error}</p>}
            {counts.length > 0 && (
              <ul className="mt-5 grid gap-x-6 gap-y-1 border-t border-line pt-4 text-sm text-muted sm:grid-cols-2">
                {counts.map(([r, n]) => (
                  <li key={r} className="flex justify-between">
                    <span>{REASON_TEXT[r] ?? r}</span>
                    <span className="font-mono tabular-nums text-ink-2">{n}</span>
                  </li>
                ))}
              </ul>
            )}
          </section>

          <section className="flex flex-col rounded-2xl border border-line bg-surface p-5 shadow-sm">
            <div className="mb-3 flex items-baseline justify-between">
              <h2 className="font-mono text-[11px] tracking-wider text-muted uppercase">On-chain</h2>
              <span className="font-mono text-[10px] text-faint">service {d?.serviceId}</span>
            </div>
            <ul data-testid="feed" className="flex-1">
              {d?.feed.map((f, i) => <FeedRow key={`${f.at}:${i}`} f={f} base={d.explorerTx} />)}
            </ul>
            {d && d.feed.length === 0 && <p className="text-sm text-faint">Contract events appear here as agents bind, pay, report and get revoked.</p>}
          </section>
        </div>
      </div>
    </main>
  );
}
