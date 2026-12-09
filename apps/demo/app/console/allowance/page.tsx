'use client';
import Link from 'next/link';
import { useState } from 'react';
import type { ExecuteMsg } from '@pentos/shared';
import { RequireWallet } from '@/components/connect';
import { Bar, Button, Card, ErrorLine, Field, inputCls, Mono, Stat, TxNotice, type TxState } from '@/components/ui';
import { config, txLink } from '@/lib/config';
import { chain, execute, recentEvents } from '@/lib/chain';
import { usePrincipal } from '@/lib/hooks';
import { depositMsg, InputError, positiveUmec, mecToUmec, setHumanCapMsg, shortKey, umecToMec, withdrawMsg } from '@/lib/msgs';
import { useAsync } from '@/lib/use-async';
import { useWallet } from '@/lib/wallet';

const dec = config.chain.decimals;
const mec = (u: string | bigint) => umecToMec(u, dec);

type Action = 'deposit' | 'withdraw' | 'cap';

function AllowanceScreen() {
  const w = useWallet();
  const principal = usePrincipal();
  const owner = w.address!;
  const money = useAsync(async () => {
    const [vault, wallet, spend] = await Promise.all([chain.vault(owner), chain.balance(owner), chain.spend(owner)]);
    return { vault, wallet, spend };
  }, [owner, w.revision]);
  const pays = useAsync(() => recentEvents('pay', owner, 8), [owner, w.revision]);
  const [action, setAction] = useState<Action>('deposit');
  const [amount, setAmount] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const [tx, setTx] = useState<TxState>({ kind: 'idle' });

  if (principal.loading && !principal.data) return <p className="text-sm text-muted">Loading…</p>;
  if (!principal.data)
    return (
      <Card title="Allowance">
        <p className="text-sm text-muted">
          Bind your ME ID first.{' '}
          <Link className="underline" href="/console">
            Go to Bind
          </Link>
        </p>
      </Card>
    );

  const spent = BigInt(money.data?.spend.human_spent ?? '0');
  const cap = BigInt(money.data?.spend.human_cap ?? principal.data.human_daily_cap ?? '0');

  async function submit() {
    if (!w.client || tx.kind === 'busy') return;
    setErr(null);
    let msg: ExecuteMsg;
    let funds: string | undefined;
    const what = action === 'deposit' ? 'Deposit' : action === 'withdraw' ? 'Withdraw' : 'Set daily cap';
    try {
      if (action === 'deposit') {
        funds = positiveUmec(amount, dec);
        msg = depositMsg();
      } else if (action === 'withdraw') {
        msg = withdrawMsg(positiveUmec(amount, dec));
      } else {
        msg = setHumanCapMsg(mecToUmec(amount === '' ? '0' : amount, dec));
      }
    } catch (e) {
      if (e instanceof InputError) return setErr(e.message);
      throw e;
    }
    setTx({ kind: 'busy', what });
    try {
      const r = await execute(w.client, owner, msg, funds);
      setTx({ kind: 'ok', what, hash: r.txHash });
      setAmount('');
      w.bump();
    } catch (e) {
      setTx({ kind: 'err', what, message: (e as Error).message });
    }
  }

  return (
    <>
      <Card title="Vault">
        <div className="grid grid-cols-2 gap-4">
          <Stat label="Vault balance" value={<span data-testid="vault-balance">{money.data ? mec(money.data.vault) : '…'}</span>} sub="MEC, spendable by agents with pay" />
          <Stat label="Wallet" value={money.data ? mec(money.data.wallet) : '…'} sub="MEC" />
        </div>
        <ErrorLine error={money.error} />
      </Card>

      <Card title="Today across all agents">
        <div className="space-y-2">
          <div className="flex items-baseline justify-between">
            <span className="text-2xl font-semibold tabular-nums" data-testid="spent-today">
              {mec(spent)}
            </span>
            <span className="text-sm text-muted">
              {cap === 0n ? (
                <span data-testid="human-cap" className="font-medium text-amber-800">
                  Cap not set
                </span>
              ) : (
                <>
                  of <span data-testid="human-cap">{`${mec(cap)} MEC`}</span>
                </>
              )}
            </span>
          </div>
          <Bar value={Number(spent)} max={Number(cap)} label="Spent today" />
          <p className="text-xs text-muted">
            {cap === 0n
              ? 'Cap not set: payments are blocked until you set one (Change → Set cap).'
              : 'The contract refuses any payment that would pass this cap, whichever agent sends it. Resets at 00:00 UTC.'}
          </p>
        </div>
      </Card>

      <Card title="Change">
        <div className="space-y-3">
          <div className="grid grid-cols-3 gap-1 rounded-xl border border-line bg-canvas p-1" role="tablist">
            {(['deposit', 'withdraw', 'cap'] as const).map((a) => (
              <button
                key={a}
                role="tab"
                aria-selected={action === a}
                // switching while a tx is pending would allow a second submit of another kind
                disabled={tx.kind === 'busy'}
                onClick={() => {
                  setAction(a);
                  setErr(null);
                  setTx({ kind: 'idle' });
                  setAmount(a === 'cap' && cap > 0n ? mec(cap) : '');
                }}
                className={`min-h-10 rounded-lg text-sm disabled:cursor-not-allowed disabled:opacity-60 ${action === a ? 'bg-surface font-medium text-ink shadow-sm ring-1 ring-line' : 'text-muted'}`}
              >
                {a === 'deposit' ? 'Deposit' : a === 'withdraw' ? 'Withdraw' : 'Set cap'}
              </button>
            ))}
          </div>
          <form
            className="space-y-3"
            onSubmit={(e) => {
              e.preventDefault();
              void submit();
            }}
          >
            <Field
              label={action === 'cap' ? 'Shared daily cap (MEC)' : 'Amount (MEC)'}
              error={err}
              hint={action === 'cap' ? 'Across every agent you own. 0 blocks all payments.' : undefined}
            >
              <input className={inputCls} inputMode="decimal" placeholder="0.0" value={amount} onChange={(e) => setAmount(e.target.value)} name="amount" />
            </Field>
            <Button className="w-full" type="submit" busy={tx.kind === 'busy'}>
              {action === 'deposit' ? 'Deposit' : action === 'withdraw' ? 'Withdraw' : 'Set cap'}
            </Button>
            <TxNotice state={tx} />
          </form>
        </div>
      </Card>

      <Card title="Recent payments">
        <ErrorLine error={pays.error} />
        {pays.data && pays.data.length === 0 && <p className="text-sm text-muted">No payments yet.</p>}
        <ul className="divide-y divide-line">
          {pays.data?.map((p) => {
            const link = txLink(p.txHash);
            return (
              <li key={`${p.txHash}:${p.attrs.nonce}`} className="flex items-center justify-between gap-2 py-2 text-sm">
                <div className="min-w-0">
                  <div className="tabular-nums">{mec(p.attrs.amount ?? '0')} MEC</div>
                  <Mono className="text-xs text-muted">
                    to {shortKey(p.attrs.to ?? '', 8)} · agent {shortKey(p.attrs.agent ?? '', 4)}
                  </Mono>
                </div>
                {link ? (
                  <a className="shrink-0 text-xs text-muted underline" href={link} target="_blank" rel="noreferrer">
                    #{p.height}
                  </a>
                ) : (
                  <span className="shrink-0 text-xs text-muted">#{p.height}</span>
                )}
              </li>
            );
          })}
        </ul>
      </Card>
    </>
  );
}

export default function Page() {
  return (
    <RequireWallet>
      <AllowanceScreen />
    </RequireWallet>
  );
}
