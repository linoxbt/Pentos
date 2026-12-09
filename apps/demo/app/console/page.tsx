'use client';
import { useState } from 'react';
import { RequireWallet } from '@/components/connect';
import { Button, Card, ErrorLine, fmtDate, Mono, Pill, TxNotice, type TxState } from '@/components/ui';
import { config } from '@/lib/config';
import { execute } from '@/lib/chain';
import { useAgents, usePrincipal } from '@/lib/hooks';
import { agentStatus, bindMsg, shortKey, type Attestation } from '@/lib/msgs';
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

/**
 * The attestor allows a few checks a minute per address, so the ME ID check is cached:
 * a found attestation until shortly before it expires, "no ME ID" for a minute. Errors
 * are not cached. Refresh binding (an explicit action) always asks again.
 */
const attestCache = new Map<string, { at: number; v: MeIdCheck }>();
async function attestCached(address: string, force = false): Promise<MeIdCheck> {
  const now = Date.now();
  const c = attestCache.get(address);
  if (!force && c) {
    if (c.v.kind === 'found' && c.v.att.expiry - 60 > now / 1000) return c.v;
    if (c.v.kind === 'none' && now - c.at < 60_000) return c.v;
  }
  const v = await attest(address);
  if (v.kind === 'error') attestCache.delete(address);
  else attestCache.set(address, { at: now, v });
  return v;
}

function BindScreen() {
  const w = useWallet();
  const principal = usePrincipal();
  const nowSecs = Math.floor(Date.now() / 1000);
  const p = principal.data;
  const live = !!p && p.bound && p.attested_until > nowSecs;
  // check the ME ID when there is no live binding; this also yields the attestation to sign
  // once per address (cached), not on every refetch: the attestor is rate limited
  const check = useAsync(async () => (w.address && !principal.loading && !live ? attestCached(w.address) : null), [w.address, principal.loading, live]);
  const agents = useAgents();
  const activeAgents = agents.data ? agents.data.filter((a) => agentStatus(a) === 'active').length : null;
  const [tx, setTx] = useState<TxState>({ kind: 'idle' });

  async function bind(fresh: boolean) {
    if (!w.client || !w.address) return;
    const what = p ? 'Refresh binding' : 'Bind ME ID';
    setTx({ kind: 'busy', what });
    try {
      let c = check.data;
      if (fresh || !c || c.kind !== 'found' || c.att.expiry - 60 < Math.floor(Date.now() / 1000)) c = await attestCached(w.address, fresh);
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
            <div className="text-xs text-muted">Checking address</div>
            <Mono className="text-ink-2">
              <span data-testid="checked-address">{w.address}</span>
            </Mono>
          </div>
          {p && (
            <dl className="grid grid-cols-2 gap-3 text-sm">
              <div>
                <dt className="text-xs text-muted">Binding valid until</dt>
                <dd data-testid="binding-expiry">{fmtDate(p.attested_until)}</dd>
              </div>
              <div>
                <dt className="text-xs text-muted">ME ID (did_hash)</dt>
                <dd>
                  <Mono>{shortKey(p.did_hash, 6)}</Mono>
                </dd>
              </div>
              <div>
                <dt className="text-xs text-muted">Active agents</dt>
                <dd title="Registered, not revoked and not expired">{activeAgents ?? '…'}</dd>
              </div>
              <div>
                <dt className="text-xs text-muted">Revocations</dt>
                <dd>{p.revocations}</dd>
              </div>
            </dl>
          )}
          {check.data?.kind === 'none' && (
            <p className="text-sm text-muted">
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
      <p className="px-1 text-xs leading-relaxed text-muted">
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
