'use client';
import type { ButtonHTMLAttributes, ReactNode } from 'react';
import { txLink } from '@/lib/config';

export function Card({ title, children, right, className = '' }: { title?: ReactNode; children: ReactNode; right?: ReactNode; className?: string }) {
  return (
    <section className={`rounded-2xl border border-line bg-surface p-4 shadow-[0_1px_2px_rgb(14_17_22/0.04)] ${className}`}>
      {(title || right) && (
        <header className="mb-3 flex items-center justify-between gap-2">
          {title && <h2 className="font-mono text-[11px] font-medium uppercase tracking-[0.08em] text-muted">{title}</h2>}
          {right}
        </header>
      )}
      {children}
    </section>
  );
}

type Variant = 'primary' | 'ghost' | 'danger';
const styles: Record<Variant, string> = {
  primary: 'bg-brand text-white hover:bg-brand-600 disabled:bg-line-strong disabled:text-faint',
  ghost: 'border border-brand/40 text-brand hover:border-brand hover:bg-brand-soft disabled:border-line disabled:text-faint',
  danger: 'bg-rose-600 text-white hover:bg-rose-500 disabled:bg-rose-100 disabled:text-rose-300',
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
      <span className="text-xs font-medium text-ink-2">{label}</span>
      {children}
      {error ? <span className="block text-xs text-rose-600">{error}</span> : hint ? <span className="block text-xs text-muted">{hint}</span> : null}
    </label>
  );
}

export const inputCls =
  'w-full min-h-11 rounded-xl border border-line-strong bg-surface px-3 text-base text-ink placeholder:text-faint focus:border-brand focus:ring-2 focus:ring-brand/15 focus:outline-none';

type Tone = 'ok' | 'warn' | 'bad' | 'neutral';
const tones: Record<Tone, string> = {
  ok: 'bg-emerald-50 text-emerald-700 ring-emerald-200',
  warn: 'bg-amber-50 text-amber-700 ring-amber-200',
  bad: 'bg-rose-50 text-rose-700 ring-rose-200',
  neutral: 'bg-canvas text-ink-2 ring-line',
};
export function Pill({ tone = 'neutral', children }: { tone?: Tone; children: ReactNode }) {
  return <span className={`inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium ring-1 ring-inset ${tones[tone]}`}>{children}</span>;
}

export function Stat({ label, value, sub }: { label: string; value: ReactNode; sub?: ReactNode }) {
  return (
    <div>
      <div className="text-xs text-muted">{label}</div>
      <div className="text-2xl font-semibold tabular-nums tracking-tight">{value}</div>
      {sub && <div className="text-xs text-faint">{sub}</div>}
    </div>
  );
}

export function Bar({ value, max, label }: { value: number; max: number; label?: string }) {
  const pct = max > 0 ? Math.min(100, (value / max) * 100) : 0;
  const tone = pct >= 100 ? 'bg-rose-500' : pct >= 80 ? 'bg-amber-400' : 'bg-brand';
  return (
    <div aria-label={label} role="meter" aria-valuenow={value} aria-valuemin={0} aria-valuemax={max}>
      <div className="h-2 w-full overflow-hidden rounded-full bg-brand-soft">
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
  if (state.kind === 'busy') return <p className="text-sm text-muted" role="status">{state.what}: confirm in your wallet…</p>;
  if (state.kind === 'err')
    return (
      <p className="text-sm text-rose-600" role="alert" data-testid="tx-error">
        {state.what} failed: {state.message}
      </p>
    );
  const link = txLink(state.hash);
  return (
    <p className="text-sm text-emerald-700" role="status" data-testid="tx-ok">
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
  return <p className="text-sm text-rose-600">{error}</p>;
}

export const fmtDate = (unixSecs: number) =>
  new Date(unixSecs * 1000).toLocaleString(undefined, { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
