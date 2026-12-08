'use client';
import Link from 'next/link';
import { useState } from 'react';
import { RequireWallet } from '@/components/connect';
import { Button, Card, ErrorLine, fmtDate, Stat, TxNotice, type TxState } from '@/components/ui';
import { txLink } from '@/lib/config';
import { blockTime, execute, recentEvents } from '@/lib/chain';
import { useAgents, usePrincipal } from '@/lib/hooks';
import { agentStatus, revokeAllMsg } from '@/lib/msgs';
import { useAsync } from '@/lib/use-async';
import { useWallet } from '@/lib/wallet';

function KillScreen() {
  const w = useWallet();
  const principal = usePrincipal();
  const agents = useAgents();
  const last = useAsync(async () => {
    const [ev] = await recentEvents('revoke_all', w.address!, 1);
    if (!ev) return null;
    return { ...ev, time: await blockTime(ev.height) };
  }, [w.address, w.revision]);
  const [armed, setArmed] = useState(false);
  const [tx, setTx] = useState<TxState>({ kind: 'idle' });
  const [took, setTook] = useState<number | null>(null);

  if (principal.loading && !principal.data) return <p className="text-sm text-neutral-500">Loading…</p>;
  if (!principal.data)
    return (
      <Card title="Kill switch">
        <p className="text-sm text-neutral-400">
          Nothing to stop: bind your ME ID first.{' '}
          <Link className="underline" href="/console">
            Go to Bind
          </Link>
        </p>
      </Card>
    );

  const active = (agents.data ?? []).filter((a) => agentStatus(a) === 'active').length;

  async function revokeAll() {
    if (!w.client || !w.address) return;
    const what = 'Stop all agents';
    setTx({ kind: 'busy', what });
    const t0 = performance.now();
    try {
      const r = await execute(w.client, w.address, revokeAllMsg());
      setTook(Math.round(performance.now() - t0));
      setTx({ kind: 'ok', what, hash: r.txHash });
      setArmed(false);
      w.bump();
    } catch (e) {
      setTx({ kind: 'err', what, message: (e as Error).message });
    }
  }

  const lastLink = last.data ? txLink(last.data.txHash) : null;
  return (
    <>
      <Card>
        <div className="grid grid-cols-2 gap-4">
          <Stat label="Active agents" value={<span data-testid="kill-active">{agents.data ? active : '…'}</span>} />
          <Stat
            label="Last kill switch"
            value={<span className="text-base">{last.data ? (last.data.time ? fmtDate(Date.parse(last.data.time) / 1000) : `block ${last.data.height}`) : last.loading ? '…' : 'Never'}</span>}
            sub={
              lastLink && last.data ? (
                <a className="underline" href={lastLink} target="_blank" rel="noreferrer">
                  epoch {last.data.attrs.new_epoch}
                </a>
              ) : last.data ? (
                `epoch ${last.data.attrs.new_epoch}`
              ) : undefined
            }
          />
        </div>
        <ErrorLine error={agents.error ?? last.error} />
      </Card>

      <div className="space-y-3 pt-2">
        {!armed ? (
          <button
            onClick={() => {
              setArmed(true);
              setTx({ kind: 'idle' });
            }}
            disabled={active === 0 && !!agents.data}
            className="flex aspect-square w-full items-center justify-center rounded-full bg-red-600 text-2xl font-bold tracking-tight text-white shadow-[0_0_80px_-20px] shadow-red-600 active:scale-[0.98] disabled:bg-red-950 disabled:text-red-300 disabled:shadow-none"
            data-testid="kill-button"
          >
            Stop all agents
          </button>
        ) : (
          <Card className="border-red-600/60">
            <div className="space-y-3">
              <p className="text-base">
                Revoke all <strong>{active}</strong> agents at every Pentos service, at once. Payments fail immediately; gateways refuse within
                seconds. You can register new agents afterwards.
              </p>
              <Button variant="danger" className="min-h-16 w-full text-lg" busy={tx.kind === 'busy'} onClick={() => void revokeAll()} data-testid="kill-confirm">
                Yes, stop them all
              </Button>
              <Button variant="ghost" className="w-full" onClick={() => setArmed(false)} disabled={tx.kind === 'busy'}>
                Cancel
              </Button>
            </div>
          </Card>
        )}
        <TxNotice state={tx} />
        {took !== null && tx.kind === 'ok' && <p className="text-xs text-neutral-500">Confirmed on-chain {(took / 1000).toFixed(1)} s after you approved (includes wallet polling). Gateways drop these agents on the event, usually well under a second later.</p>}
      </div>
    </>
  );
}

export default function Page() {
  return (
    <RequireWallet>
      <KillScreen />
    </RequireWallet>
  );
}
