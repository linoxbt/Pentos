'use client';
import Link from 'next/link';
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import type { AgentView, ExecuteMsg } from '@pentos/shared';
import { AgentBadge } from '@/components/agent-badge';
import { RequireWallet } from '@/components/connect';
import { Button, ErrorLine, Field, inputCls, Mono, TxNotice, type TxState } from '@/components/ui';
import { config, txLink } from '@/lib/config';
import { chain, execute, registeredAgents } from '@/lib/chain';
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
import { useAsync } from '@/lib/use-async';
import { useWallet } from '@/lib/wallet';

const dec = config.chain.decimals;
const label: Record<AgentStatus, string> = { active: 'Active', revoked: 'Revoked', expired: 'Expired', epoch: 'Killed', unbound: 'Unbound' };
const dot: Record<AgentStatus, string> = {
  active: 'bg-emerald-500',
  revoked: 'bg-rose-500',
  expired: 'bg-amber-400',
  epoch: 'bg-ink',
  unbound: 'bg-amber-400',
};
/** what each preset scope lets an agent do, in plain words */
const SCOPE_INFO: Record<string, { says: string; icon: string }> = {
  'tickets:buy': { says: 'Buy tickets', icon: 'M4 8a2 2 0 002-2h12a2 2 0 002 2v1.5a2.5 2.5 0 000 5V16a2 2 0 00-2 2H6a2 2 0 00-2-2v-1.5a2.5 2.5 0 000-5V8zm10-2v12' },
  'api:read': { says: 'Read data from services', icon: 'M2.5 12s3.5-6.5 9.5-6.5S21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12zM12 14.5a2.5 2.5 0 100-5 2.5 2.5 0 000 5z' },
  pay: { says: 'Spend MEC from your allowance', icon: 'M12 3.5a8.5 8.5 0 100 17 8.5 8.5 0 000-17zm2.6 5.4c-.5-.7-1.4-1.1-2.6-1.1-1.6 0-2.7.8-2.7 2s1 1.7 2.7 2c1.8.3 2.8.9 2.8 2.1 0 1.3-1.2 2.1-2.8 2.1-1.3 0-2.3-.5-2.8-1.3M12 6.3v1.5m0 8.5v1.5' },
};
const DAY = 86_400;

function Glyph({ d, className = 'h-3.5 w-3.5' }: { d: string; className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden>
      <path d={d} />
    </svg>
  );
}

function ScopeChip({ scope }: { scope: string }) {
  const info = SCOPE_INFO[scope];
  return (
    <span title={info?.says ?? 'Custom scope'} className="inline-flex items-center gap-1 rounded-md bg-canvas px-1.5 py-0.5 font-mono text-[11px] text-ink-2 ring-1 ring-line ring-inset">
      {info && <Glyph d={info.icon} className="h-3 w-3 text-muted" />}
      {scope}
    </span>
  );
}

/** "in 3 days", "in 4 h", "2 days ago" */
function relTime(unixSecs: number, nowSecs: number): string {
  const d = unixSecs - nowSecs;
  const a = Math.abs(d);
  const v = a >= 2 * DAY ? `${Math.round(a / DAY)} days` : a >= 3600 ? `${Math.round(a / 3600)} h` : a >= 60 ? `${Math.round(a / 60)} min` : 'moments';
  return d >= 0 ? `in ${v}` : `${v} ago`;
}

function useNow(everyMs = 30_000) {
  const [now, setNow] = useState(() => Math.floor(Date.now() / 1000));
  useEffect(() => {
    const t = setInterval(() => setNow(Math.floor(Date.now() / 1000)), everyMs);
    return () => clearInterval(t);
  }, [everyMs]);
  return now;
}

const fmtDay = (unixSecs: number) => new Date(unixSecs * 1000).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
const trim = (mec: string) => (mec.includes('.') ? mec.replace(/\.?0+$/, '') : mec);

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
        {[...PRESET_SCOPES, ...extra].map((s) => {
          const on = value.includes(s);
          const info = SCOPE_INFO[s];
          return (
            <button
              type="button"
              key={s}
              onClick={() => toggle(s)}
              aria-pressed={on}
              title={info?.says}
              className={`inline-flex min-h-9 items-center gap-1.5 rounded-lg px-2.5 font-mono text-xs ring-1 ring-inset transition-colors ${
                on ? 'bg-brand-soft text-brand ring-brand/50' : 'text-ink-2 ring-line-strong hover:ring-brand/40'
              }`}
            >
              {info && <Glyph d={info.icon} />}
              {s}
            </button>
          );
        })}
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
    <section className="rounded-2xl border border-amber-200 bg-amber-50/40 p-4 sm:p-5">
      <h2 className="text-base font-semibold text-ink">{registered ? 'Registered. Keep these keys' : 'Save these keys, then register'}</h2>
      <div className="mt-3 space-y-3" data-testid="keys-once">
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
            <li key={k.agent_pubkey} className="flex items-start gap-3 rounded-xl border border-line bg-surface p-2.5">
              <AgentBadge pubkey={k.agent_pubkey} size={28} />
              <div className="min-w-0">
              <div className="text-xs font-medium text-ink-2">{k.label}</div>
              <Mono className="select-all text-ink-2">{k.private_key}</Mono>
              </div>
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
    </section>
  );
}


/** Starting points for the form. Picking one fills the fields; any field can still be changed. */
const PRESETS = [
  { id: 'swarm', name: 'TicketDrop swarm', says: '50 agents that buy tickets and pay, 0.05 MEC a day each', label: 'swarm', scopes: ['tickets:buy', 'pay'], cap: '0.05', days: '30', count: '50' },
  { id: 'reader', name: 'Read-only agent', says: 'Reads data from services and can never spend', label: 'reader', scopes: ['api:read'], cap: '0', days: '30', count: '1' },
  { id: 'buyer', name: 'Paying agent', says: 'Buys tickets and pays, up to 0.1 MEC a day', label: 'buyer', scopes: ['tickets:buy', 'pay'], cap: '0.1', days: '30', count: '1' },
] as const;

function Composer({ onGenerated, onClose }: { onGenerated: (p: Pending) => void; onClose?: () => void }) {
  const w = useWallet();
  const now = useNow();
  const [name, setName] = useState('agent');
  const [scopes, setScopes] = useState<string[]>(['tickets:buy', 'api:read']);
  const [cap, setCap] = useState('0');
  const [days, setDays] = useState('30');
  const [count, setCount] = useState('1');
  const [err, setErr] = useState<{ field: string; message: string } | null>(null);
  const n = Number(count);
  const pays = scopes.includes('pay');
  const current = PRESETS.find((p) => p.label === name && p.cap === cap && p.days === days && p.count === count && [...p.scopes].sort().join() === [...scopes].sort().join());

  function use(p: (typeof PRESETS)[number]) {
    setName(p.label);
    setScopes([...p.scopes]);
    setCap(p.cap);
    setDays(p.days);
    setCount(p.count);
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

  // the summary only shows numbers it can read; bad input shows a dash until it is fixed
  const okN = Number.isInteger(n) && n >= 1 && n <= MAX_BATCH;
  const capNum = Number(cap);
  const okCap = cap.trim() !== '' && Number.isFinite(capNum) && capNum >= 0;
  const okDays = Number.isFinite(Number(days)) && Number(days) > 0;
  const labels = okN ? (n > 1 ? `${name}-01 to ${name}-${String(n).padStart(2, '0')}` : name) : '—';
  const e = (f: string) => (err?.field === f ? err.message : null);

  return (
    <section className="overflow-hidden rounded-2xl border border-line bg-surface">
      <div className="flex items-start justify-between gap-3 border-b border-line px-4 py-3.5 sm:px-5">
        <div>
          <h2 className="text-base font-semibold text-ink">New agents</h2>
          <p className="mt-0.5 text-sm text-muted">Keys are made in this browser. Only the public keys go on-chain.</p>
        </div>
        {onClose && (
          <button type="button" onClick={onClose} className="-mr-1 min-h-9 rounded-lg px-2 text-sm text-muted hover:bg-canvas hover:text-ink">
            Close
          </button>
        )}
      </div>

      <div className="grid gap-2 border-b border-line bg-canvas/60 p-3 sm:grid-cols-3 sm:p-4" role="group" aria-label="Start from">
        {PRESETS.map((p) => {
          const on = current?.id === p.id;
          return (
            <button
              key={p.id}
              type="button"
              onClick={() => use(p)}
              aria-pressed={on}
              className={`rounded-xl px-3 py-2.5 text-left ring-1 ring-inset transition-colors ${on ? 'bg-surface ring-2 ring-brand' : 'bg-surface/70 ring-line hover:ring-brand/40'}`}
            >
              <span className="block text-sm font-medium text-ink">{p.name}</span>
              <span className="mt-0.5 block text-xs leading-snug text-muted">{p.says}</span>
            </button>
          );
        })}
      </div>

      <div className="grid md:grid-cols-[1fr_15rem]">
        <form
          className="space-y-4 p-4 sm:p-5"
          onSubmit={(ev) => {
            ev.preventDefault();
            submit();
          }}
        >
          <Field label="Name" error={e('label')} hint={n > 1 ? 'Each agent gets a number after the name.' : undefined}>
            <input className={inputCls} value={name} onChange={(ev) => setName(ev.target.value)} maxLength={32} name="label" />
          </Field>
          <Field label="What they may do" error={e('scopes')}>
            <ScopePicker value={scopes} onChange={setScopes} />
          </Field>
          <div className="grid grid-cols-3 gap-2">
            <Field label="Spend per day (MEC)" error={e('cap')}>
              <input className={inputCls} inputMode="decimal" value={cap} onChange={(ev) => setCap(ev.target.value)} name="cap" />
            </Field>
            <Field label="Expire after (days)" error={e('expiry')}>
              <input className={inputCls} inputMode="numeric" value={days} onChange={(ev) => setDays(ev.target.value)} name="days" />
            </Field>
            <Field label="How many" error={e('count')}>
              <input className={inputCls} inputMode="numeric" value={count} onChange={(ev) => setCount(ev.target.value)} name="count" />
            </Field>
          </div>
          <Button className="w-full" type="submit">
            {n > 1 ? `Create ${n} agents` : 'Create agent'}
          </Button>
        </form>

        <aside className="border-t border-line bg-canvas/60 p-4 text-sm sm:p-5 md:border-t-0 md:border-l" aria-label="What will be created">
          <h3 className="font-medium text-ink">You are about to create</h3>
          <dl className="mt-3 space-y-3">
            <div>
              <dt className="text-xs text-muted">{okN && n > 1 ? `${n} agents` : 'Agent'}</dt>
              <dd className="mt-0.5 break-words font-medium text-ink-2">{labels}</dd>
            </div>
            <div>
              <dt className="text-xs text-muted">Allowed to</dt>
              <dd className="mt-1 space-y-1">
                {scopes.length ? (
                  scopes.map((s) => (
                    <div key={s} className="flex items-center gap-1.5 text-ink-2">
                      {SCOPE_INFO[s] ? <Glyph d={SCOPE_INFO[s].icon} className="h-3.5 w-3.5 text-muted" /> : <span className="h-3.5 w-3.5" />}
                      {SCOPE_INFO[s]?.says ?? <span className="font-mono text-xs">{s}</span>}
                    </div>
                  ))
                ) : (
                  <span className="text-rose-600">Nothing yet: pick at least one</span>
                )}
              </dd>
            </div>
            <div>
              <dt className="text-xs text-muted">Spending</dt>
              <dd className="mt-0.5 text-ink-2">
                {!pays ? (
                  'None: without pay, the cap is not used'
                ) : !okCap || !okN ? (
                  '—'
                ) : capNum === 0 ? (
                  'Nothing: the cap is 0'
                ) : (
                  <>
                    Up to {trim(cap)} MEC a day each
                    {n > 1 && <span className="block text-muted">{trim((capNum * n).toFixed(6))} MEC a day together, within your own limit</span>}
                  </>
                )}
              </dd>
            </div>
            <div>
              <dt className="text-xs text-muted">Stops working</dt>
              <dd className="mt-0.5 text-ink-2">{okDays ? fmtDay(now + Math.round(Number(days)) * DAY) : '—'}</dd>
            </div>
          </dl>
          <p className="mt-4 text-xs leading-relaxed text-muted">You will see the private keys and save them before anything is sent. At most {MAX_BATCH} per transaction.</p>
        </aside>
      </div>
    </section>
  );
}

function AgentRow({ a, now, onRevoked }: { a: AgentView; now: number; onRevoked: (label: string, hash: string) => void }) {
  const w = useWallet();
  const s = agentStatus(a);
  const live = s === 'active';
  const [open, setOpen] = useState(false);
  const [name, setName] = useState(a.label);
  const [scopes, setScopes] = useState<string[]>(a.scopes);
  const [cap, setCap] = useState(umecToMec(a.daily_spend_cap, dec));
  const [days, setDays] = useState('');
  const [confirmRevoke, setConfirmRevoke] = useState(false);
  const [copied, setCopied] = useState(false);
  const [tx, setTx] = useState<TxState>({ kind: 'idle' });
  const [err, setErr] = useState<string | null>(null);
  const scopeKey = a.scopes.join(',');
  const editable = s !== 'revoked' && s !== 'epoch';
  const soon = live && a.expiry - now < 3 * DAY;
  const capMec = trim(umecToMec(a.daily_spend_cap, dec));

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

  async function copyKey() {
    try {
      await navigator.clipboard.writeText(a.agent_pubkey);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {}
  }

  return (
    <li className={`px-4 py-3.5 sm:px-5 ${open ? 'bg-canvas/60' : ''}`} data-testid="agent-row" data-status={s}>
      <div className="grid grid-cols-[auto_1fr_auto] items-center gap-x-3 gap-y-2 md:grid-cols-[auto_minmax(0,1.3fr)_minmax(0,1.2fr)_6.5rem_6rem_9rem]">
        <AgentBadge pubkey={a.agent_pubkey} size={40} dim={!live} />
        <div className="min-w-0">
          <div className={`truncate font-medium ${live ? 'text-ink' : 'text-muted'}`}>{a.label}</div>
          <button type="button" onClick={() => void copyKey()} className="font-mono text-xs text-muted hover:text-ink" title="Copy the public key">
            {copied ? 'Copied' : shortKey(a.agent_pubkey)}
          </button>
        </div>
        {/* status, then the edit toggle: on phones they sit at the end of the first line */}
        <div className="flex items-center gap-2 md:order-last md:justify-end">
          <span className="inline-flex items-center gap-1.5 text-xs font-medium text-ink-2 md:text-sm md:font-normal">
            <span className={`h-2 w-2 rounded-full ${dot[s]}`} />
            {label[s]}
          </span>
          <button
            type="button"
            onClick={() => setOpen((o) => !o)}
            aria-expanded={open}
            aria-label={`${open ? 'Close' : editable ? 'Edit' : 'Details'} ${a.label}`}
            className="min-h-9 rounded-lg px-2.5 text-sm font-medium text-brand hover:bg-brand-soft"
          >
            {open ? 'Close' : editable ? 'Edit' : 'Details'}
          </button>
        </div>
        <div className="col-span-3 flex flex-wrap gap-1 md:col-span-1">
          {a.scopes.map((sc) => (
            <ScopeChip key={sc} scope={sc} />
          ))}
        </div>
        <div className="col-span-3 flex justify-between gap-3 text-xs text-muted md:contents">
          <span className="tabular-nums md:text-sm md:text-ink-2">
            {a.scopes.includes('pay') && capMec !== '0' ? `${capMec} MEC/day` : <span className="text-muted">No spending</span>}
          </span>
          <span className={`tabular-nums md:text-sm ${soon ? 'font-medium text-amber-700' : 'md:text-ink-2'}`} title={new Date(a.expiry * 1000).toLocaleString()}>
            <span className="md:hidden">{s === 'expired' ? 'Expired ' : 'Expires '}</span>
            {relTime(a.expiry, now)}
          </span>
        </div>
      </div>
      {!open && <div className="mt-2 empty:hidden"><TxNotice state={tx} /></div>}
      {open && editable && (
        <div className="mt-4 space-y-3 rounded-xl border border-line bg-surface p-3 sm:p-4">
          <Field label="Name">
            <input className={inputCls} value={name} onChange={(e) => setName(e.target.value)} maxLength={32} />
          </Field>
          <Field label="What it may do">
            <ScopePicker value={scopes} onChange={setScopes} />
          </Field>
          <div className="grid grid-cols-2 gap-2">
            <Field label="Spend per day (MEC)">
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
              <Button variant="ghost" className="border-rose-200 text-rose-700 hover:border-rose-400 hover:bg-rose-50" onClick={() => setConfirmRevoke(true)}>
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
      {open && !editable && (
        <div className="mt-3 space-y-2 rounded-xl border border-line bg-surface p-3 text-sm text-muted">
          <p>
            {s === 'epoch'
              ? 'Stopped by the kill switch. A killed agent cannot be brought back; create a new one instead.'
              : 'Revoked. The key no longer works at any Pentos service, and this cannot be undone.'}
          </p>
          <Mono className="block text-ink-2">{a.agent_pubkey}</Mono>
          <TxNotice state={tx} />
        </div>
      )}
    </li>
  );
}

const FILTERS: Array<'all' | AgentStatus> = ['all', 'active', 'revoked', 'expired', 'epoch'];

/** One tile per agent, oldest first, coloured by status. */
function Fleet({ agents }: { agents: AgentView[] }) {
  return (
    <div className="flex flex-wrap gap-1" role="img" aria-label={`${agents.length} agents: ${agents.filter((a) => a.valid).length} can act`}>
      {agents.map((a) => {
        const s = agentStatus(a);
        return <span key={a.agent_pubkey} title={`${a.label}: ${label[s]}`} className={`h-3 w-3 rounded-[3px] ${s === 'active' ? 'bg-emerald-500' : s === 'epoch' ? 'bg-ink/80' : s === 'revoked' ? 'bg-rose-400' : 'bg-amber-300'}`} />;
      })}
    </div>
  );
}

function Fact({ term, children, note }: { term: string; children: ReactNode; note?: ReactNode }) {
  return (
    <div className="min-w-0 px-4 py-3 sm:px-5">
      <dt className="text-xs text-muted">{term}</dt>
      <dd className="mt-1 truncate text-lg font-semibold tracking-tight text-ink tabular-nums">{children}</dd>
      {note && <dd className="mt-0.5 truncate text-xs text-muted">{note}</dd>}
    </div>
  );
}

function AgentsScreen() {
  const w = useWallet();
  const now = useNow();
  const principal = usePrincipal();
  const agents = useAgents();
  const spend = useAsync(async () => (w.address ? chain.spend(w.address) : null), [w.address, w.revision]);
  const [filter, setFilter] = useState<'all' | AgentStatus>('active');
  const [query, setQuery] = useState('');
  const [pending, setPending] = useState<Pending | null>(null);
  const [composing, setComposing] = useState<boolean | null>(null);
  const [revoked, setRevoked] = useState<{ label: string; hash: string } | null>(null);

  const list = useMemo(() => agents.data ?? [], [agents.data]);
  if (principal.loading && !principal.data) return <p className="text-sm text-muted">Loading…</p>;
  if (!principal.data)
    return (
      <section className="rounded-2xl border border-line bg-surface p-5 sm:p-6">
        <div className="flex -space-x-2" aria-hidden>
          {['02a1', '03b7', '02c9'].map((k, i) => (
            <span key={k} className="rounded-[11px] ring-4 ring-surface" style={{ zIndex: 3 - i }}>
              <AgentBadge pubkey={k.repeat(17)} size={40} dim />
            </span>
          ))}
        </div>
        <h1 className="mt-4 text-xl font-semibold tracking-tight text-ink">Bind your ME ID before you add agents</h1>
        <p className="mt-2 max-w-prose text-sm leading-relaxed text-muted">
          Every agent answers to one verified human. Binding links this wallet to your ME ID, so services can see that your agents share one
          person&apos;s quota and that you can switch them all off.
        </p>
        <Link href="/console" className="mt-4 inline-flex min-h-11 items-center rounded-xl bg-brand px-4 text-sm font-semibold text-white hover:bg-brand-600">
          Go to Bind
        </Link>
      </section>
    );

  const counts = Object.fromEntries(FILTERS.map((f) => [f, f === 'all' ? list.length : list.filter((a) => agentStatus(a) === f).length])) as Record<string, number>;
  const q = query.trim().toLowerCase();
  const shown = list.filter((a) => (filter === 'all' || agentStatus(a) === filter) && (!q || a.label.toLowerCase().includes(q) || a.agent_pubkey.includes(q)));
  const active = list.filter((a) => a.valid);
  const payers = active.filter((a) => a.scopes.includes('pay'));
  const capSum = payers.reduce((t, a) => t + BigInt(a.daily_spend_cap), 0n);
  const humanCap = spend.data ? BigInt(spend.data.human_cap) : null;
  const next = [...active].sort((x, y) => x.expiry - y.expiry)[0];
  const showComposer = !pending && (composing ?? list.length === 0) && !agents.loading;

  return (
    <div className="space-y-5">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div className="min-w-0">
          <h1 className="text-2xl font-semibold tracking-tight text-ink">Agents</h1>
          <p className="mt-1 text-sm text-muted">
            {list.length === 0
              ? 'None yet. Each agent you create is tied to your ME ID and can be switched off at any time.'
              : `${active.length} of ${list.length} can act for you right now.`}
          </p>
        </div>
        {!pending && list.length > 0 && !showComposer && (
          <Button onClick={() => setComposing(true)} className="inline-flex items-center gap-1.5">
            <Glyph d="M12 5v14M5 12h14" className="h-4 w-4" />
            New agents
          </Button>
        )}
      </header>

      {list.length > 0 && (
        <section className="rounded-2xl border border-line bg-surface">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line px-4 py-3 sm:px-5">
            <Fleet agents={list} />
            <div className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted" aria-hidden>
              {(['active', 'revoked', 'expired', 'epoch'] as const).map((s) =>
                counts[s] ? (
                  <span key={s} className="inline-flex items-center gap-1">
                    <span className={`h-2 w-2 rounded-[2px] ${s === 'active' ? 'bg-emerald-500' : s === 'epoch' ? 'bg-ink/80' : s === 'revoked' ? 'bg-rose-400' : 'bg-amber-300'}`} />
                    {counts[s]} {label[s].toLowerCase()}
                  </span>
                ) : null,
              )}
            </div>
          </div>
          <dl className="grid grid-cols-2 sm:grid-cols-3 [&>div:nth-child(2)]:border-l [&>div:nth-child(2)]:border-line [&>div:nth-child(3)]:col-span-2 [&>div:nth-child(3)]:border-t [&>div:nth-child(3)]:border-line sm:[&>div:nth-child(3)]:col-span-1 sm:[&>div:nth-child(3)]:border-t-0 sm:[&>div:nth-child(3)]:border-l">
            <Fact term="Can act now" note={`${payers.length} of them can spend`}>
              <span data-testid="active-count">{active.length}</span>
            </Fact>
            <Fact
              term="Could spend per day"
              note={
                humanCap === null ? 'Your daily limit is loading' : humanCap === 0n ? 'No daily limit set yet' : capSum > humanCap ? `Capped at your ${trim(umecToMec(humanCap, dec))} MEC limit` : `Your limit: ${trim(umecToMec(humanCap, dec))} MEC`
              }
            >
              {trim(umecToMec(capSum, dec))} MEC
            </Fact>
            <Fact term="Next to expire" note={next ? fmtDay(next.expiry) : undefined}>
              {next ? (
                <span className={next.expiry - now < 3 * DAY ? 'text-amber-700' : ''}>
                  {next.label} <span className="text-sm font-normal text-muted">{relTime(next.expiry, now)}</span>
                </span>
              ) : (
                <span className="text-muted">None active</span>
              )}
            </Fact>
          </dl>
        </section>
      )}

      {pending && pending.owner === w.address ? (
        <RegisterKeys
          pending={pending}
          onChange={setPending}
          onDone={() => {
            setPending(null);
            setComposing(false);
          }}
        />
      ) : (
        showComposer && <Composer onGenerated={setPending} onClose={list.length > 0 ? () => setComposing(false) : undefined} />
      )}

      {list.length > 0 && (
        <section className="overflow-hidden rounded-2xl border border-line bg-surface">
          <div className="flex flex-wrap items-center gap-2 border-b border-line px-4 py-3 sm:px-5">
            <div className="-mx-1 flex gap-1 overflow-x-auto px-1 pb-0.5">
              {FILTERS.map((f) => (
                <button
                  key={f}
                  onClick={() => setFilter(f)}
                  aria-pressed={filter === f}
                  className={`min-h-9 shrink-0 rounded-lg px-3 text-sm ${filter === f ? 'bg-ink font-medium text-white' : 'text-muted hover:bg-canvas hover:text-ink'}`}
                >
                  {f === 'all' ? 'All' : label[f]} <span className={filter === f ? 'text-white/70' : 'text-faint'}>{counts[f]}</span>
                </button>
              ))}
            </div>
            <input
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Find by name or key"
              aria-label="Find an agent by name or key"
              className="ml-auto min-h-9 w-full rounded-lg border border-line-strong bg-surface px-3 text-sm placeholder:text-faint focus:border-brand focus:ring-2 focus:ring-brand/15 focus:outline-none sm:w-56"
            />
          </div>
          <div className="hidden grid-cols-[40px_minmax(0,1.3fr)_minmax(0,1.2fr)_6.5rem_6rem_9rem] gap-x-3 border-b border-line px-5 py-2 text-xs text-muted md:grid">
            <span />
            <span>Agent</span>
            <span>Allowed to</span>
            <span>Spending</span>
            <span>Expiry</span>
            <span>Status</span>
          </div>
          <div className="px-4 empty:hidden sm:px-5">
            <ErrorLine error={agents.error} />
            {revoked && (
              <p className="py-2 text-sm text-emerald-700" role="status">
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
          </div>
          {shown.length === 0 ? (
            <p className="px-5 py-8 text-center text-sm text-muted">
              {agents.loading ? 'Loading…' : q ? `No agent matches “${query.trim()}”.` : `No ${filter === 'all' ? '' : label[filter as AgentStatus].toLowerCase() + ' '}agents.`}
            </p>
          ) : (
            <ul className="divide-y divide-line">
              {shown.map((a) => (
                <AgentRow key={a.agent_pubkey} a={a} now={now} onRevoked={(l, hash) => setRevoked({ label: l, hash })} />
              ))}
            </ul>
          )}
        </section>
      )}
    </div>
  );
}

export default function Page() {
  return (
    <RequireWallet>
      <AgentsScreen />
    </RequireWallet>
  );
}
