'use client';
import Link from 'next/link';
import { useEffect, useMemo, useState } from 'react';
import type { AgentView, ExecuteMsg } from '@pentos/shared';
import { RequireWallet } from '@/components/connect';
import { Button, Card, ErrorLine, Field, fmtDate, inputCls, Mono, Pill, TxNotice, type TxState } from '@/components/ui';
import { config } from '@/lib/config';
import { execute } from '@/lib/chain';
import { useAgents, usePrincipal } from '@/lib/hooks';
import {
  agentsFile,
  agentStatus,
  expiryFromDays,
  generateAgents,
  InputError,
  MAX_BATCH,
  mecToUmec,
  parseScopes,
  PRESET_SCOPES,
  revokeAgentMsg,
  shortKey,
  umecToMec,
  updateAgentMsg,
  type AgentStatus,
  type GeneratedAgent,
} from '@/lib/msgs';
import { useWallet } from '@/lib/wallet';

const dec = config.chain.decimals;
const tone = (s: AgentStatus) => (s === 'active' ? 'ok' : s === 'expired' || s === 'unbound' ? 'warn' : 'bad');
const label: Record<AgentStatus, string> = { active: 'Active', revoked: 'Revoked', expired: 'Expired', epoch: 'Killed', unbound: 'Unbound' };

function ScopePicker({ value, onChange }: { value: string[]; onChange: (s: string[]) => void }) {
  const [custom, setCustom] = useState('');
  const extra = value.filter((s) => !(PRESET_SCOPES as readonly string[]).includes(s));
  const toggle = (s: string) => onChange(value.includes(s) ? value.filter((x) => x !== s) : [...value, s]);
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap gap-2">
        {[...PRESET_SCOPES, ...extra].map((s) => (
          <button
            type="button"
            key={s}
            onClick={() => toggle(s)}
            aria-pressed={value.includes(s)}
            className={`min-h-9 rounded-full px-3 font-mono text-xs ring-1 ring-inset ${value.includes(s) ? 'bg-brand-soft text-brand ring-brand/50' : 'text-ink-2 ring-line-strong'}`}
          >
            {s}
          </button>
        ))}
      </div>
      <div className="flex gap-2">
        <input
          className={`${inputCls} font-mono text-sm`}
          placeholder="custom:scope"
          value={custom}
          onChange={(e) => setCustom(e.target.value.toLowerCase())}
          aria-label="Custom scope"
        />
        <Button
          type="button"
          variant="ghost"
          onClick={() => {
            if (custom && !value.includes(custom)) onChange([...value, custom]);
            setCustom('');
          }}
        >
          Add
        </Button>
      </div>
    </div>
  );
}

function KeysOnce({ keys, owner, onDone }: { keys: GeneratedAgent[]; owner: string; onDone: () => void }) {
  const [saved, setSaved] = useState(false);
  const file = useMemo(() => agentsFile(keys, { chainId: config.chain.chainId, contract: config.chain.contract, owner }), [keys, owner]);
  const [href, setHref] = useState<string>();
  useEffect(() => {
    const url = URL.createObjectURL(new Blob([file], { type: 'application/json' }));
    setHref(url);
    return () => URL.revokeObjectURL(url);
  }, [file]);
  return (
    <Card title="Save these keys now" className="border-amber-200">
      <div className="space-y-3" data-testid="keys-once">
        <p className="text-sm text-amber-700">
          These private keys are shown once. Pentos never stores them; anyone holding one can act as that agent until you revoke it.
        </p>
        <a
          href={href}
          download={`pentos-agents-${keys.length}.json`}
          onClick={() => setSaved(true)}
          className="flex min-h-11 items-center justify-center rounded-xl bg-brand text-sm font-semibold text-white hover:bg-brand-600"
        >
          Download agents.json ({keys.length})
        </a>
        <ul className="max-h-72 space-y-2 overflow-auto">
          {keys.map((k) => (
            <li key={k.agent_pubkey} className="rounded-xl border border-line bg-canvas p-2">
              <div className="text-xs text-muted">{k.label}</div>
              <Mono className="select-all text-ink-2">{k.private_key}</Mono>
            </li>
          ))}
        </ul>
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={saved} onChange={(e) => setSaved(e.target.checked)} className="size-5" />I saved the keys
        </label>
        <Button className="w-full" disabled={!saved} onClick={onDone}>
          Done
        </Button>
      </div>
    </Card>
  );
}

function NewAgents({ onCreated }: { onCreated: (k: GeneratedAgent[]) => void }) {
  const w = useWallet();
  const [name, setName] = useState('agent');
  const [scopes, setScopes] = useState<string[]>(['tickets:buy', 'api:read']);
  const [cap, setCap] = useState('0');
  const [days, setDays] = useState('30');
  const [count, setCount] = useState('1');
  const [err, setErr] = useState<{ field: string; message: string } | null>(null);
  const [tx, setTx] = useState<TxState>({ kind: 'idle' });
  const n = Number(count);

  async function submit() {
    if (!w.client || !w.address) return;
    setErr(null);
    let built;
    try {
      built = generateAgents(
        {
          label: name,
          scopes: parseScopes(scopes),
          dailyCapUmec: mecToUmec(cap, dec, 'cap'),
          expiry: expiryFromDays(Number(days), Math.floor(Date.now() / 1000)),
        },
        n,
        // each fresh key signs its own registration (proof of possession)
        { chainId: config.chain.chainId, contract: config.chain.contract, owner: w.address },
      );
    } catch (e) {
      if (e instanceof InputError) return setErr({ field: e.field, message: e.message });
      throw e;
    }
    const what = n === 1 ? 'Register agent' : `Register ${n} agents`;
    setTx({ kind: 'busy', what });
    try {
      const r = await execute(w.client, w.address, built.msg);
      setTx({ kind: 'ok', what, hash: r.txHash });
      onCreated(built.keys);
      w.bump();
    } catch (e) {
      setTx({ kind: 'err', what, message: (e as Error).message });
    }
  }

  const e = (f: string) => (err?.field === f ? err.message : null);
  return (
    <Card title="New agents">
      <form
        className="space-y-3"
        onSubmit={(ev) => {
          ev.preventDefault();
          void submit();
        }}
      >
        <Field label="Label" error={e('label')} hint={n > 1 ? `Numbered: ${name}-01 … ${name}-${String(n).padStart(2, '0')}` : undefined}>
          <input className={inputCls} value={name} onChange={(ev) => setName(ev.target.value)} maxLength={32} name="label" />
        </Field>
        <Field label="Scopes" error={e('scopes')}>
          <ScopePicker value={scopes} onChange={setScopes} />
        </Field>
        <div className="grid grid-cols-3 gap-2">
          <Field label="Cap (MEC/day)" error={e('cap')}>
            <input className={inputCls} inputMode="decimal" value={cap} onChange={(ev) => setCap(ev.target.value)} name="cap" />
          </Field>
          <Field label="Expiry (days)" error={e('expiry')}>
            <input className={inputCls} inputMode="numeric" value={days} onChange={(ev) => setDays(ev.target.value)} name="days" />
          </Field>
          <Field label="How many" error={e('count')}>
            <input className={inputCls} inputMode="numeric" value={count} onChange={(ev) => setCount(ev.target.value)} name="count" />
          </Field>
        </div>
        <p className="text-xs text-muted">
          Keys are generated in this browser. Only public keys go on-chain, {MAX_BATCH} per transaction at most. The cap only matters with the{' '}
          <span className="font-mono">pay</span> scope.
        </p>
        <Button className="w-full" busy={tx.kind === 'busy'} type="submit">
          {n > 1 ? `Create ${n} agents` : 'Create agent'}
        </Button>
        <TxNotice state={tx} />
      </form>
    </Card>
  );
}

function AgentRow({ a }: { a: AgentView }) {
  const w = useWallet();
  const s = agentStatus(a);
  const [open, setOpen] = useState(false);
  const [name, setName] = useState(a.label);
  const [scopes, setScopes] = useState<string[]>(a.scopes);
  const [cap, setCap] = useState(umecToMec(a.daily_spend_cap, dec));
  const [days, setDays] = useState('');
  const [confirmRevoke, setConfirmRevoke] = useState(false);
  const [tx, setTx] = useState<TxState>({ kind: 'idle' });
  const [err, setErr] = useState<string | null>(null);

  async function run(what: string, build: () => ExecuteMsg | null) {
    if (!w.client || !w.address) return;
    setErr(null);
    let msg;
    try {
      msg = build();
    } catch (e) {
      return setErr((e as Error).message);
    }
    if (!msg) return setErr('Nothing changed');
    setTx({ kind: 'busy', what });
    try {
      const r = await execute(w.client, w.address, msg);
      setTx({ kind: 'ok', what, hash: r.txHash });
      setConfirmRevoke(false);
      w.bump();
    } catch (e) {
      setTx({ kind: 'err', what, message: (e as Error).message });
    }
  }

  return (
    <li className="rounded-xl border border-line p-3" data-testid="agent-row" data-status={s}>
      <button className="flex w-full items-start justify-between gap-2 text-left" onClick={() => setOpen((o) => !o)} aria-expanded={open}>
        <div className="min-w-0">
          <div className="truncate font-medium">{a.label}</div>
          <Mono className="text-muted">{shortKey(a.agent_pubkey)}</Mono>
        </div>
        <Pill tone={tone(s)}>{label[s]}</Pill>
      </button>
      <div className="mt-2 flex flex-wrap gap-1">
        {a.scopes.map((sc) => (
          <span key={sc} className="rounded border border-line bg-canvas px-1.5 py-0.5 font-mono text-[11px] text-ink-2">
            {sc}
          </span>
        ))}
      </div>
      <div className="mt-2 flex justify-between text-xs text-muted">
        <span>cap {umecToMec(a.daily_spend_cap, dec)} MEC/day</span>
        <span>until {fmtDate(a.expiry)}</span>
      </div>
      {open && s !== 'revoked' && s !== 'epoch' && (
        <div className="mt-3 space-y-3 border-t border-line pt-3">
          <Field label="Label">
            <input className={inputCls} value={name} onChange={(e) => setName(e.target.value)} maxLength={32} />
          </Field>
          <Field label="Scopes">
            <ScopePicker value={scopes} onChange={setScopes} />
          </Field>
          <div className="grid grid-cols-2 gap-2">
            <Field label="Cap (MEC/day)">
              <input className={inputCls} inputMode="decimal" value={cap} onChange={(e) => setCap(e.target.value)} />
            </Field>
            <Field label="Extend (days from now)">
              <input className={inputCls} inputMode="numeric" placeholder="unchanged" value={days} onChange={(e) => setDays(e.target.value)} />
            </Field>
          </div>
          <ErrorLine error={err} />
          <div className="grid grid-cols-2 gap-2">
            <Button
              variant="ghost"
              busy={tx.kind === 'busy'}
              onClick={() =>
                void run('Update agent', () =>
                  updateAgentMsg(a, {
                    label: name,
                    scopes,
                    dailyCapUmec: mecToUmec(cap, dec, 'cap'),
                    expiry: days ? expiryFromDays(Number(days), Math.floor(Date.now() / 1000)) : undefined,
                  }),
                )
              }
            >
              Save
            </Button>
            {confirmRevoke ? (
              <Button variant="danger" busy={tx.kind === 'busy'} onClick={() => void run('Revoke agent', () => revokeAgentMsg(a.agent_pubkey))}>
                Confirm revoke
              </Button>
            ) : (
              <Button variant="ghost" className="text-rose-600" onClick={() => setConfirmRevoke(true)}>
                Revoke
              </Button>
            )}
          </div>
          <TxNotice state={tx} />
        </div>
      )}
    </li>
  );
}

const FILTERS: Array<'all' | AgentStatus> = ['all', 'active', 'revoked', 'expired', 'epoch'];

function AgentsScreen() {
  const w = useWallet();
  const principal = usePrincipal();
  const agents = useAgents();
  const [filter, setFilter] = useState<'all' | AgentStatus>('active');
  const [fresh, setFresh] = useState<GeneratedAgent[] | null>(null);

  if (principal.loading && !principal.data) return <p className="text-sm text-muted">Loading…</p>;
  if (!principal.data)
    return (
      <Card title="Agents">
        <p className="text-sm text-muted">
          Bind your ME ID first.{' '}
          <Link className="underline" href="/console">
            Go to Bind
          </Link>
        </p>
      </Card>
    );

  const list = agents.data ?? [];
  const counts = Object.fromEntries(FILTERS.map((f) => [f, f === 'all' ? list.length : list.filter((a) => agentStatus(a) === f).length]));
  const shown = filter === 'all' ? list : list.filter((a) => agentStatus(a) === filter);
  return (
    <>
      {fresh ? <KeysOnce keys={fresh} owner={w.address!} onDone={() => setFresh(null)} /> : <NewAgents onCreated={setFresh} />}
      <Card title={<span data-testid="active-count">Agents ({counts.active} active)</span>}>
        <div className="-mx-1 mb-3 flex gap-1 overflow-x-auto pb-1">
          {FILTERS.map((f) => (
            <button
              key={f}
              onClick={() => setFilter(f)}
              aria-pressed={filter === f}
              className={`min-h-9 shrink-0 rounded-full px-3 text-xs ${filter === f ? 'bg-ink text-white' : 'text-muted ring-1 ring-inset ring-line'}`}
            >
              {f === 'all' ? 'All' : label[f]} {counts[f]}
            </button>
          ))}
        </div>
        <ErrorLine error={agents.error} />
        {shown.length === 0 ? (
          <p className="text-sm text-muted">{agents.loading ? 'Loading…' : 'No agents here.'}</p>
        ) : (
          <ul className="space-y-2">
            {shown.map((a) => (
              <AgentRow key={`${a.agent_pubkey}:${w.revision}`} a={a} />
            ))}
          </ul>
        )}
      </Card>
    </>
  );
}

export default function Page() {
  return (
    <RequireWallet>
      <AgentsScreen />
    </RequireWallet>
  );
}
