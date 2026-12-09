'use client';
import Link from 'next/link';
import { useEffect, useMemo, useState } from 'react';
import type { AgentView, ExecuteMsg } from '@pentos/shared';
import { RequireWallet } from '@/components/connect';
import { Button, Card, ErrorLine, Field, fmtDate, inputCls, Mono, Pill, TxNotice, type TxState } from '@/components/ui';
import { config, txLink } from '@/lib/config';
import { execute, registeredAgents } from '@/lib/chain';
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

/** The scopes and cap the swarm runner (scripts/swarm.ts) expects in agents.json. */
const TICKETDROP_PRESET = { label: 'swarm', scopes: ['tickets:buy', 'pay'], cap: '0.05', days: '30', count: '50' } as const;

function ScopePicker({ value, onChange }: { value: string[]; onChange: (s: string[]) => void }) {
  const [custom, setCustom] = useState('');
  const extra = value.filter((s) => !(PRESET_SCOPES as readonly string[]).includes(s));
  const toggle = (s: string) => onChange(value.includes(s) ? value.filter((x) => x !== s) : [...value, s]);
  const add = () => {
    const c = custom.trim();
    if (c && !value.includes(c)) onChange([...value, c]);
    setCustom('');
  };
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
          onKeyDown={(e) => {
            // Enter adds the scope; it must not submit the surrounding form
            if (e.key === 'Enter') {
              e.preventDefault();
              add();
            }
          }}
          aria-label="Custom scope"
        />
        <Button type="button" variant="ghost" onClick={add}>
          Add
        </Button>
      </div>
    </div>
  );
}

interface Pending {
  keys: GeneratedAgent[];
  msg: ExecuteMsg;
  owner: string;
  /** save: keys shown, nothing broadcast yet; registered: on-chain, keys still shown until Done */
  phase: 'save' | 'sending' | 'registered' | 'failed';
}

/** Warn before leaving the page while agent keys are only in memory. */
function useLeaveGuard(active: boolean) {
  useEffect(() => {
    if (!active) return;
    const h = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    // In-app links (next/link) never fire beforeunload. Catch them in the capture
    // phase, before React's handler on the root, and ask first.
    const click = (e: MouseEvent) => {
      if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      const a = (e.target as Element | null)?.closest?.('a[href]') as HTMLAnchorElement | null;
      if (!a || a.hasAttribute('download') || (a.target && a.target !== '_self')) return;
      const to = new URL(a.href, location.href);
      if (to.origin !== location.origin || (to.pathname === location.pathname && to.search === location.search)) return;
      if (window.confirm(LEAVE_WARNING)) return;
      e.preventDefault();
      e.stopPropagation();
    };
    window.addEventListener('beforeunload', h);
    document.addEventListener('click', click, true);
    return () => {
      window.removeEventListener('beforeunload', h);
      document.removeEventListener('click', click, true);
    };
  }, [active]);
}

const LEAVE_WARNING = 'The agent keys on this page are not saved anywhere. Leave and lose them?';

/**
 * The keys are generated and shown before anything is broadcast. The human saves them,
 * ticks "I saved the keys", then registers; the keys stay on screen until Done.
 */
function RegisterKeys({ pending, onChange, onDone }: { pending: Pending; onChange: (p: Pending | null) => void; onDone: () => void }) {
  const w = useWallet();
  const { keys, owner, phase } = pending;
  const [saved, setSaved] = useState(false);
  const [copied, setCopied] = useState(false);
  const [tx, setTx] = useState<TxState>({ kind: 'idle' });
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const file = useMemo(() => agentsFile(keys, { chainId: config.chain.chainId, contract: config.chain.contract, owner }), [keys, owner]);
  const [href, setHref] = useState<string>();
  useEffect(() => {
    const url = URL.createObjectURL(new Blob([file], { type: 'application/json' }));
    setHref(url);
    return () => URL.revokeObjectURL(url);
  }, [file]);
  useLeaveGuard(true);
  const n = keys.length;
  const what = n === 1 ? 'Register agent' : `Register ${n} agents`;

  async function register() {
    if (!w.client || !w.address) return;
    onChange({ ...pending, phase: 'sending' });
    setTx({ kind: 'busy', what });
    try {
      const r = await execute(w.client, w.address, pending.msg);
      setTx({ kind: 'ok', what, hash: r.txHash });
      onChange({ ...pending, phase: 'registered' });
      w.bump();
    } catch (e) {
      // a timeout or a lost response does not mean the tx failed: ask the chain first
      try {
        const found = await registeredAgents(keys.map((k) => k.agent_pubkey));
        const mine = found.filter((v) => v && v.owner === w.address).length;
        if (mine === n) {
          setTx({ kind: 'idle' });
          onChange({ ...pending, phase: 'registered' });
          w.bump();
          return;
        }
        setTx({ kind: 'err', what, message: `${(e as Error).message}${mine ? ` (${mine} of ${n} agents are on-chain)` : ' (none of these agents is on-chain)'}` });
      } catch {
        setTx({ kind: 'err', what, message: `${(e as Error).message} (the chain could not be checked: these keys may be registered, keep them)` });
      }
      onChange({ ...pending, phase: 'failed' });
    }
  }

  async function copyAll() {
    try {
      await navigator.clipboard.writeText(file);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      setCopied(false);
    }
  }

  const registered = phase === 'registered';
  return (
    <Card title={registered ? 'Registered: keep these keys' : 'Save these keys, then register'} className="border-amber-200">
      <div className="space-y-3" data-testid="keys-once">
        <p className="text-sm text-amber-800">
          {registered
            ? 'These private keys stay on screen until you press Done, then they are gone. Pentos never stores them; anyone holding one can act as that agent until you revoke it.'
            : 'Nothing is on-chain yet. Save the private keys first: Pentos never stores them and cannot show them again.'}
        </p>
        <div className="grid grid-cols-[1fr_auto] gap-2">
          <a
            href={href}
            download={`pentos-agents-${n}.json`}
            className="flex min-h-11 items-center justify-center rounded-xl bg-brand px-3 text-sm font-semibold text-white hover:bg-brand-600"
          >
            Download agents.json ({n})
          </a>
          <Button type="button" variant="ghost" onClick={() => void copyAll()}>
            {copied ? 'Copied' : 'Copy all'}
          </Button>
        </div>
        <ul className="max-h-72 space-y-2 overflow-auto">
          {keys.map((k) => (
            <li key={k.agent_pubkey} className="rounded-xl border border-line bg-canvas p-2">
              <div className="text-xs text-muted">{k.label}</div>
              <Mono className="select-all text-ink-2">{k.private_key}</Mono>
            </li>
          ))}
        </ul>
        {!registered && (
          <>
            <label className="flex items-center gap-2 text-sm">
              <input type="checkbox" checked={saved} onChange={(e) => setSaved(e.target.checked)} className="size-5" disabled={phase === 'sending'} />I saved the keys
            </label>
            <Button className="w-full" disabled={!saved} busy={phase === 'sending'} onClick={() => void register()}>
              {phase === 'failed' ? `Try again: ${what.toLowerCase()}` : what}
            </Button>
            {phase !== 'sending' &&
              (confirmDiscard ? (
                <div className="flex items-center justify-between gap-2 text-sm">
                  <span className="text-rose-700">{phase === 'failed' ? 'Discard? If the transaction lands later, these keys are lost.' : 'Discard these keys?'}</span>
                  <Button variant="danger" onClick={() => onChange(null)}>
                    Discard
                  </Button>
                </div>
              ) : (
                <button type="button" className="text-xs text-muted underline" onClick={() => setConfirmDiscard(true)}>
                  Discard without registering
                </button>
              ))}
          </>
        )}
        <TxNotice state={tx} />
        {registered && tx.kind === 'idle' && (
          <p className="text-sm text-emerald-700" role="status" data-testid="tx-ok">
            The wallet did not confirm in time, but all {n} agents are on-chain.
          </p>
        )}
        {registered && (
          <Button className="w-full" onClick={onDone}>
            Done
          </Button>
        )}
      </div>
    </Card>
  );
}

function NewAgents({ onGenerated }: { onGenerated: (p: Pending) => void }) {
  const w = useWallet();
  const [name, setName] = useState('agent');
  const [scopes, setScopes] = useState<string[]>(['tickets:buy', 'api:read']);
  const [cap, setCap] = useState('0');
  const [days, setDays] = useState('30');
  const [count, setCount] = useState('1');
  const [err, setErr] = useState<{ field: string; message: string } | null>(null);
  const n = Number(count);

  function preset() {
    setName(TICKETDROP_PRESET.label);
    setScopes([...TICKETDROP_PRESET.scopes]);
    setCap(TICKETDROP_PRESET.cap);
    setDays(TICKETDROP_PRESET.days);
    setCount(TICKETDROP_PRESET.count);
    setErr(null);
  }

  function submit() {
    if (!w.client || !w.address) return;
    setErr(null);
    let built;
    try {
      // keys and the RegisterAgents message, built in one place; nothing is sent here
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
    onGenerated({ keys: built.keys, msg: built.msg, owner: w.address, phase: 'save' });
  }

  const e = (f: string) => (err?.field === f ? err.message : null);
  return (
    <Card
      title="New agents"
      right={
        <button type="button" onClick={preset} className="min-h-9 rounded-full px-3 text-xs font-medium text-brand ring-1 ring-brand/40 ring-inset hover:bg-brand-soft">
          TicketDrop demo preset
        </button>
      }
    >
      <form
        className="space-y-3"
        onSubmit={(ev) => {
          ev.preventDefault();
          submit();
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
          Keys are generated in this browser and shown to you before anything is sent. Only public keys go on-chain, {MAX_BATCH} per transaction at
          most. The cap only matters with the <span className="font-mono">pay</span> scope. The TicketDrop preset makes the 50 agents the swarm runner
          expects: <span className="font-mono">tickets:buy</span> and <span className="font-mono">pay</span>, 0.05 MEC a day each.
        </p>
        <Button className="w-full" type="submit">
          {n > 1 ? `Create ${n} agents` : 'Create agent'}
        </Button>
      </form>
    </Card>
  );
}

function AgentRow({ a, onRevoked }: { a: AgentView; onRevoked: (label: string, hash: string) => void }) {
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
  const scopeKey = a.scopes.join(',');

  // the row keeps its key across refetches (so tx results stay visible); follow chain changes while closed
  useEffect(() => {
    if (open) return;
    setName(a.label);
    setScopes(scopeKey ? scopeKey.split(',') : []);
    setCap(umecToMec(a.daily_spend_cap, dec));
  }, [open, a.label, scopeKey, a.daily_spend_cap]);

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
      // a revoked row leaves the Active filter, so the screen keeps this result
      if (what === 'Revoke agent') onRevoked(a.label, r.txHash);
      setConfirmRevoke(false);
      setDays('');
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
      {!open && <TxNotice state={tx} />}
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
          {confirmRevoke && s === 'active' && (
            <p className="rounded-lg border border-rose-200 bg-rose-50 p-2 text-sm text-rose-800" role="alert">
              Revoking an active agent lowers your reputation by 20, and it cannot be undone: the key stops working at every Pentos service.
            </p>
          )}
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
              <Button variant="ghost" className="text-rose-700" onClick={() => setConfirmRevoke(true)}>
                Revoke
              </Button>
            )}
          </div>
          {confirmRevoke && (
            <button type="button" className="text-xs text-muted underline" onClick={() => setConfirmRevoke(false)} disabled={tx.kind === 'busy'}>
              Cancel
            </button>
          )}
          <TxNotice state={tx} />
        </div>
      )}
      {open && (s === 'revoked' || s === 'epoch') && <TxNotice state={tx} />}
    </li>
  );
}

const FILTERS: Array<'all' | AgentStatus> = ['all', 'active', 'revoked', 'expired', 'epoch'];

function AgentsScreen() {
  const w = useWallet();
  const principal = usePrincipal();
  const agents = useAgents();
  const [filter, setFilter] = useState<'all' | AgentStatus>('active');
  const [pending, setPending] = useState<Pending | null>(null);
  const [revoked, setRevoked] = useState<{ label: string; hash: string } | null>(null);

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
      {pending && pending.owner === w.address ? (
        <RegisterKeys pending={pending} onChange={setPending} onDone={() => setPending(null)} />
      ) : (
        <NewAgents onGenerated={setPending} />
      )}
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
        {revoked && (
          <p className="mb-3 text-sm text-emerald-700" role="status">
            Revoked {revoked.label}.{' '}
            {txLink(revoked.hash) ? (
              <a className="underline" href={txLink(revoked.hash)!} target="_blank" rel="noreferrer">
                tx {revoked.hash.slice(0, 10)}…
              </a>
            ) : (
              <Mono>tx {revoked.hash.slice(0, 10)}…</Mono>
            )}
          </p>
        )}
        {shown.length === 0 ? (
          <p className="text-sm text-muted">{agents.loading ? 'Loading…' : 'No agents here.'}</p>
        ) : (
          <ul className="space-y-2">
            {shown.map((a) => (
              <AgentRow key={a.agent_pubkey} a={a} onRevoked={(l, hash) => setRevoked({ label: l, hash })} />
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
