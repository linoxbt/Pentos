'use client';
import Link from 'next/link';
import { useState } from 'react';
import type { Discovery, ReceiptView } from '@pentos/shared';
import { RequireWallet } from '@/components/connect';
import { Bar, Button, Card, ErrorLine, Field, inputCls, Mono, Pill, Stat } from '@/components/ui';
import { config } from '@/lib/config';
import { chain } from '@/lib/chain';
import { usePrincipal } from '@/lib/hooks';
import { shortKey } from '@/lib/msgs';
import { verifyUsageProof, type UsageProof } from '@/lib/proof';
import { useAsync } from '@/lib/use-async';
import { useWallet } from '@/lib/wallet';

const RECENT_EPOCHS = 6;

interface HumanUsage {
  used: number;
  quota: number;
  remaining: number;
  window: string;
  resets_at: number;
}

async function getJson<T>(url: string): Promise<T> {
  const r = await fetch(url, { headers: { accept: 'application/json' } });
  if (!r.ok) throw new Error(`${new URL(url).host}: HTTP ${r.status}`);
  return r.json() as Promise<T>;
}

function ServiceCard({ origin, didHash, epochSecs }: { origin: string; didHash: string; epochSecs: number }) {
  const { revision } = useWallet();
  const info = useAsync(async () => {
    const disc = await getJson<Discovery>(`${origin}/.well-known/pentos.json`);
    const [usage, onchain] = await Promise.all([
      getJson<HumanUsage>(`${origin}/pentos/v1/human/${didHash}`).catch(() => null),
      chain.service(disc.service_id).catch(() => null),
    ]);
    const current = Math.floor(Date.now() / 1000 / epochSecs);
    const epochs = Array.from({ length: RECENT_EPOCHS }, (_, i) => current - 1 - i);
    const receipts = await Promise.all(
      epochs.map(async (e) => ({ epoch: e, r: await chain.receipt(disc.service_id, e).catch(() => null) })),
    );
    return { disc, usage, onchain, receipts: receipts.filter((x): x is { epoch: number; r: ReceiptView } => !!x.r) };
  }, [origin, didHash, epochSecs, revision]);

  const [epoch, setEpoch] = useState('');
  const [check, setCheck] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);

  async function fetchProof(e: number) {
    if (!info.data) return;
    setBusy(true);
    setCheck(null);
    try {
      const receipt = await chain.receipt(info.data.disc.service_id, e);
      if (!receipt) return setCheck({ ok: false, text: `No receipt on-chain for epoch ${e}` });
      const res = await fetch(`${origin}/pentos/v1/proof/${e}/${didHash}`);
      if (res.status === 404) return setCheck({ ok: true, text: `No usage by you in epoch ${e} (${receipt.humans} humans, ${receipt.total_units} units)` });
      if (!res.ok) return setCheck({ ok: false, text: `Gateway answered HTTP ${res.status}` });
      const proof = (await res.json()) as UsageProof;
      const v = verifyUsageProof(proof, receipt.merkle_root, didHash);
      setCheck(
        v.ok
          ? { ok: true, text: `Verified: ${proof.units} units in epoch ${e}, proven against the on-chain root ${shortKey(receipt.merkle_root, 6)}` }
          : { ok: false, text: `Proof rejected: ${v.why}` },
      );
    } catch (err) {
      setCheck({ ok: false, text: (err as Error).message });
    } finally {
      setBusy(false);
    }
  }

  const d = info.data;
  return (
    <Card
      title={d ? d.disc.service_id : new URL(origin).host}
      right={d?.onchain ? <Pill tone={d.onchain.verified ? 'ok' : 'neutral'}>{d.onchain.verified ? 'Verified service' : 'Unverified'}</Pill> : null}
    >
      <ErrorLine error={info.error} />
      {!d && !info.error && <p className="text-sm text-neutral-500">Loading…</p>}
      {d && (
        <div className="space-y-4">
          {d.usage ? (
            <div className="space-y-2" data-testid="service-usage">
              <div className="flex items-baseline justify-between">
                <span className="text-2xl font-semibold tabular-nums">{d.usage.used}</span>
                <span className="text-sm text-neutral-500">
                  of {d.usage.quota} units per {d.usage.window === '1d' ? 'day' : d.usage.window === '1h' ? 'hour' : 'minute'}
                </span>
              </div>
              <Bar value={d.usage.used} max={d.usage.quota} label="Units used" />
              <p className="text-xs text-neutral-500">Shared by all your agents. Resets {new Date(d.usage.resets_at * 1000).toLocaleTimeString()}.</p>
            </div>
          ) : (
            <p className="text-sm text-neutral-500">This gateway does not publish live usage.</p>
          )}
          {d.onchain && d.onchain.policy_hash !== d.disc.policy_hash && (
            <p className="text-sm text-red-400">The policy this gateway serves does not match the hash registered on-chain.</p>
          )}
          <div>
            <div className="mb-1 text-xs text-neutral-500">Last receipts (epoch {epochSecs} s)</div>
            {d.receipts.length === 0 ? (
              <p className="text-sm text-neutral-500">None in the last {RECENT_EPOCHS} epochs.</p>
            ) : (
              <ul className="divide-y divide-neutral-800 text-sm">
                {d.receipts.map(({ epoch: e, r }) => (
                  <li key={e} className="flex items-center justify-between gap-2 py-2">
                    <div>
                      <div className="tabular-nums">#{e}</div>
                      <Mono className="text-xs text-neutral-500">root {shortKey(r.merkle_root, 6)}</Mono>
                    </div>
                    <button className="text-xs text-neutral-300 underline" onClick={() => void fetchProof(e)} disabled={busy}>
                      {r.total_units} units · check mine
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
          <form
            className="flex items-end gap-2"
            onSubmit={(ev) => {
              ev.preventDefault();
              if (/^\d+$/.test(epoch)) void fetchProof(Number(epoch));
            }}
          >
            <Field label="Fetch my proof for epoch">
              <input className={inputCls} inputMode="numeric" value={epoch} onChange={(e) => setEpoch(e.target.value)} placeholder="epoch" />
            </Field>
            <Button variant="ghost" type="submit" busy={busy}>
              Fetch
            </Button>
          </form>
          {check && (
            <p className={`text-sm ${check.ok ? 'text-green-400' : 'text-red-400'}`} data-testid="proof-result">
              {check.text}
            </p>
          )}
        </div>
      )}
    </Card>
  );
}

function UsageScreen() {
  const w = useWallet();
  const principal = usePrincipal();
  const rep = useAsync(() => chain.reputation(w.address!), [w.address, w.revision]);
  const cfg = useAsync(() => chain.config(), []);

  if (principal.loading && !principal.data) return <p className="text-sm text-neutral-500">Loading…</p>;
  if (!principal.data)
    return (
      <Card title="Usage">
        <p className="text-sm text-neutral-400">
          Bind your ME ID first.{' '}
          <Link className="underline" href="/console">
            Go to Bind
          </Link>
        </p>
      </Card>
    );
  const r = rep.data;
  const tone = !r ? 'neutral' : r.score >= 500 ? 'ok' : r.score >= 300 ? 'warn' : 'bad';
  return (
    <>
      <Card title="Reputation" right={r ? <Pill tone={tone}>{r.score >= 300 ? 'Good standing' : 'Low'}</Pill> : null}>
        <div className="grid grid-cols-2 gap-4">
          <Stat label="Score" value={<span data-testid="rep-score">{r?.score ?? '…'}</span>} sub="0 to 1000" />
          <Stat label="Tenure" value={r ? `${r.tenure_days} d` : '…'} />
          <Stat label="Reports against you" value={r?.reports_against ?? '…'} sub="from verified services" />
          <Stat label="Kill switch uses" value={r?.revocations ?? '…'} />
        </div>
        <ErrorLine error={rep.error} />
      </Card>
      {config.services.length === 0 && (
        <Card title="Services">
          <p className="text-sm text-neutral-500">No services configured (NEXT_PUBLIC_PENTOS_SERVICES).</p>
        </Card>
      )}
      {cfg.data &&
        config.services.map((origin) => <ServiceCard key={origin} origin={origin} didHash={principal.data!.did_hash} epochSecs={cfg.data!.epoch_secs} />)}
      <ErrorLine error={cfg.error} />
    </>
  );
}

export default function Page() {
  return (
    <RequireWallet>
      <UsageScreen />
    </RequireWallet>
  );
}
