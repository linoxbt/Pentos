'use client';
import { useState } from 'react';
import { RequireWallet } from '@/components/connect';
import { Button, Card, ErrorLine, fmtDate, Mono, Pill, TxNotice, type TxState } from '@/components/ui';
import { config } from '@/lib/config';
import { execute } from '@/lib/chain';
import { usePrincipal } from '@/lib/hooks';
import { bindMsg, shortKey, type Attestation } from '@/lib/msgs';
import { useAsync } from '@/lib/use-async';
import { useWallet } from '@/lib/wallet';

type MeIdCheck = { kind: 'found'; att: Attestation } | { kind: 'none' } | { kind: 'error'; message: string };

async function attest(address: string): Promise<MeIdCheck> {
  if (!config.attestorUrl) return { kind: 'error', message: 'NEXT_PUBLIC_PENTOS_ATTESTOR_URL is not set' };
  let res: Response;
  try {
    res = await fetch(`${config.attestorUrl}/v1/attest`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ address }),
    });
  } catch {
    return { kind: 'error', message: 'The attestor is unreachable' };
  }
  const body = (await res.json().catch(() => ({}))) as Partial<Attestation> & { reason?: string; retry_after?: number };
  if (res.status === 404 && body.reason === 'no_me_id') return { kind: 'none' };
  if (res.status === 429) return { kind: 'error', message: `Too many checks; try again in ${body.retry_after ?? 60} s` };
  if (!res.ok || !body.sig) return { kind: 'error', message: body.reason ?? `Attestor error ${res.status}` };
  if (body.address !== address) return { kind: 'error', message: 'The attestor answered for a different address' };
  return { kind: 'found', att: body as Attestation };
}

function BindScreen() {
  const w = useWallet();
  const principal = usePrincipal();
  const nowSecs = Math.floor(Date.now() / 1000);
  const p = principal.data;
  const live = !!p && p.bound && p.attested_until > nowSecs;
  // check the ME ID when there is no live binding; this also yields the attestation to sign
  const check = useAsync(async () => (w.address && !principal.loading && !live ? attest(w.address) : null), [w.address, principal.loading, live, w.revision]);
  const [tx, setTx] = useState<TxState>({ kind: 'idle' });

  async function bind(fresh: boolean) {
    if (!w.client || !w.address) return;
    const what = p ? 'Refresh binding' : 'Bind ME ID';
    setTx({ kind: 'busy', what });
    try {
      let c = check.data;
      if (fresh || !c || c.kind !== 'found' || c.att.expiry - 60 < Math.floor(Date.now() / 1000)) c = await attest(w.address);
      if (c.kind === 'none') throw new Error('No ME ID on this address');
      if (c.kind === 'error') throw new Error(c.message);
      const r = await execute(w.client, w.address, bindMsg(c.att, p ? { did_hash: p.did_hash, bound: p.bound } : null));
      setTx({ kind: 'ok', what, hash: r.txHash });
      w.bump();
    } catch (e) {
      setTx({ kind: 'err', what, message: (e as Error).message });
    }
  }

  let status: React.ReactNode = <Pill>Checking…</Pill>;
  if (live) status = <Pill tone="ok">Verified human</Pill>;
  else if (p && !live) status = <Pill tone="warn">Binding expired</Pill>;
  else if (check.data?.kind === 'found') status = <Pill tone="warn">ME ID found, not bound</Pill>;
  else if (check.data?.kind === 'none') status = <Pill tone="bad">No ME ID on this address</Pill>;
  else if (check.data?.kind === 'error' || check.error) status = <Pill tone="bad">Check failed</Pill>;

  return (
    <>
      <Card title="ME ID">
        <div className="space-y-3">
          <div data-testid="me-id-status">{status}</div>
          <div>
            <div className="text-xs text-neutral-500">Checking address</div>
            <Mono className="text-neutral-200">
              <span data-testid="checked-address">{w.address}</span>
            </Mono>
          </div>
          {p && (
            <dl className="grid grid-cols-2 gap-3 text-sm">
              <div>
                <dt className="text-xs text-neutral-500">Binding valid until</dt>
                <dd data-testid="binding-expiry">{fmtDate(p.attested_until)}</dd>
              </div>
              <div>
                <dt className="text-xs text-neutral-500">ME ID (did_hash)</dt>
                <dd>
                  <Mono>{shortKey(p.did_hash, 6)}</Mono>
                </dd>
              </div>
              <div>
                <dt className="text-xs text-neutral-500">Active agents</dt>
                <dd>{p.agent_count}</dd>
              </div>
              <div>
                <dt className="text-xs text-neutral-500">Revocations</dt>
                <dd>{p.revocations}</dd>
              </div>
            </dl>
          )}
          {check.data?.kind === 'none' && (
            <p className="text-sm text-neutral-400">
              The ME ID is bound to your ME Pass wallet address. If you connected Keplr with a different mnemonic, import the ME Pass mnemonic or open
              this page in the ME Pass browser.
            </p>
          )}
          <ErrorLine error={check.data?.kind === 'error' ? check.data.message : (check.error ?? principal.error)} />
          {!p && check.data?.kind === 'found' && (
            <Button className="w-full" busy={tx.kind === 'busy'} onClick={() => void bind(false)}>
              Bind ME ID
            </Button>
          )}
          {p && (
            <Button variant={live ? 'ghost' : 'primary'} className="w-full" busy={tx.kind === 'busy'} onClick={() => void bind(true)}>
              Refresh binding
            </Button>
          )}
          <TxNotice state={tx} />
        </div>
      </Card>
      <p className="px-1 text-xs leading-relaxed text-neutral-500">
        Binding records a hash of your ME ID on {config.chain.chainId}. One ME ID binds to one address, so every agent you register is counted
        as you at every Pentos service. Bindings last 7 days; refresh keeps your agents.
      </p>
    </>
  );
}

export default function Page() {
  return (
    <RequireWallet>
      <BindScreen />
    </RequireWallet>
  );
}
