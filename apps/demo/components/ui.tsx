'use client';
import type { ButtonHTMLAttributes, ReactNode } from 'react';
import { txLink } from '@/lib/config';

export function Card({ title, children, right, className = '' }: { title?: ReactNode; children: ReactNode; right?: ReactNode; className?: string }) {
  return (
    <section className={`rounded-2xl border border-neutral-800 bg-neutral-900/60 p-4 ${className}`}>
      {(title || right) && (
        <header className="mb-3 flex items-center justify-between gap-2">
          {title && <h2 className="text-sm font-medium uppercase tracking-wide text-neutral-400">{title}</h2>}
          {right}
        </header>
      )}
      {children}
    </section>
  );
}

type Variant = 'primary' | 'ghost' | 'danger';
const styles: Record<Variant, string> = {
  primary: 'bg-neutral-100 text-neutral-950 hover:bg-white disabled:bg-neutral-700 disabled:text-neutral-400',
  ghost: 'border border-neutral-700 text-neutral-100 hover:border-neutral-500 disabled:text-neutral-600',
  danger: 'bg-red-600 text-white hover:bg-red-500 disabled:bg-red-950 disabled:text-red-300',
};

export function Button({ variant = 'primary', busy, children, className = '', ...rest }: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: Variant; busy?: boolean }) {
  return (
    <button
      {...rest}
      disabled={rest.disabled || busy}
      className={`min-h-11 rounded-xl px-4 text-sm font-semibold transition-colors disabled:cursor-not-allowed ${styles[variant]} ${className}`}
    >
      {busy ? 'Working…' : children}
    </button>
  );
}

export function Field({ label, hint, error, children }: { label: string; hint?: ReactNode; error?: string | null; children: ReactNode }) {
  return (
    <label className="block space-y-1">
      <span className="text-xs font-medium text-neutral-400">{label}</span>
      {children}
      {error ? <span className="block text-xs text-red-400">{error}</span> : hint ? <span className="block text-xs text-neutral-500">{hint}</span> : null}
    </label>
  );
}

export const inputCls =
  'w-full min-h-11 rounded-xl border border-neutral-700 bg-neutral-950 px-3 text-base text-neutral-100 placeholder:text-neutral-600 focus:border-neutral-400 focus:outline-none';

type Tone = 'ok' | 'warn' | 'bad' | 'neutral';
const tones: Record<Tone, string> = {
  ok: 'bg-green-500/15 text-green-400 ring-green-500/30',
  warn: 'bg-amber-500/15 text-amber-300 ring-amber-500/30',
  bad: 'bg-red-500/15 text-red-400 ring-red-500/30',
  neutral: 'bg-neutral-800 text-neutral-300 ring-neutral-700',
};
export function Pill({ tone = 'neutral', children }: { tone?: Tone; children: ReactNode }) {
  return <span className={`inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium ring-1 ring-inset ${tones[tone]}`}>{children}</span>;
}

export function Stat({ label, value, sub }: { label: string; value: ReactNode; sub?: ReactNode }) {
  return (
    <div>
      <div className="text-xs text-neutral-500">{label}</div>
      <div className="text-2xl font-semibold tabular-nums tracking-tight">{value}</div>
      {sub && <div className="text-xs text-neutral-500">{sub}</div>}
    </div>
  );
}

export function Bar({ value, max, label }: { value: number; max: number; label?: string }) {
  const pct = max > 0 ? Math.min(100, (value / max) * 100) : 0;
  const tone = pct >= 100 ? 'bg-red-500' : pct >= 80 ? 'bg-amber-400' : 'bg-neutral-200';
  return (
    <div aria-label={label} role="meter" aria-valuenow={value} aria-valuemin={0} aria-valuemax={max}>
      <div className="h-2 w-full overflow-hidden rounded-full bg-neutral-800">
        <div className={`h-full rounded-full ${tone}`} style={{ width: `${pct}%` }} />
      </div>
    </div>
  );
}

export function Mono({ children, className = '' }: { children: ReactNode; className?: string }) {
  return <span className={`font-mono text-[13px] break-all ${className}`}>{children}</span>;
}

export type TxState = { kind: 'idle' } | { kind: 'busy'; what: string } | { kind: 'ok'; what: string; hash: string } | { kind: 'err'; what: string; message: string };

export function TxNotice({ state }: { state: TxState }) {
  if (state.kind === 'idle') return null;
  if (state.kind === 'busy') return <p className="text-sm text-neutral-400" role="status">{state.what}: confirm in your wallet…</p>;
  if (state.kind === 'err')
    return (
      <p className="text-sm text-red-400" role="alert" data-testid="tx-error">
        {state.what} failed: {state.message}
      </p>
    );
  const link = txLink(state.hash);
  return (
    <p className="text-sm text-green-400" role="status" data-testid="tx-ok">
      {state.what} done.{' '}
      {link ? (
        <a className="underline" href={link} target="_blank" rel="noreferrer">
          tx {state.hash.slice(0, 10)}…
        </a>
      ) : (
        <Mono>tx {state.hash.slice(0, 10)}…</Mono>
      )}
    </p>
  );
}

export function ErrorLine({ error }: { error: string | null | undefined }) {
  if (!error) return null;
  return <p className="text-sm text-red-400">{error}</p>;
}

export const fmtDate = (unixSecs: number) =>
  new Date(unixSecs * 1000).toLocaleString(undefined, { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
