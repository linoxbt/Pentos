'use client';
import Image from 'next/image';
import Link from 'next/link';
import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { config } from '@/lib/config';
import { usePrincipal } from '@/lib/hooks';
import { WalletProvider, useWallet } from '@/lib/wallet';
import { WALLETS, isMobileUa, shortAddress, trimDecimals, walletMeta } from '@/lib/wallets';
import { Button, ErrorLine, Field, inputCls } from './ui';

export const FAUCET_URL = 'https://www.mec.me/en-US/faucet';

/** WalletProvider plus the picker dialog, for the root layout. */
export function WalletRoot({ children }: { children: ReactNode }) {
  return (
    <WalletProvider>
      {children}
      <WalletPicker />
    </WalletProvider>
  );
}

type MarkMeta = { name: string; logo?: string };

function Mark({ meta, size = 36 }: { meta: MarkMeta; size?: number }) {
  const r = Math.round(size * 0.26);
  if (meta.logo)
    return (
      <Image
        src={meta.logo}
        alt=""
        loading="eager"
        unoptimized
        aria-hidden
        width={size}
        height={size}
        className="shrink-0 ring-1 ring-black/5"
        style={{ width: size, height: size, borderRadius: r }}
      />
    );
  // the devnet test signer has no brand: a plain amber key badge
  return (
    <span aria-hidden className="inline-flex shrink-0 items-center justify-center bg-amber-500 text-white" style={{ width: size, height: size, borderRadius: r }}>
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" style={{ width: size * 0.55, height: size * 0.55 }}>
        <circle cx="8" cy="15" r="4" />
        <path d="M10.8 12.2L20 3m-3 3l3 3m-6 0l2 2" />
      </svg>
    </span>
  );
}

const DEV_MARK: MarkMeta = { name: 'Devnet mnemonic' };
const markFor = (kind: string | null) => (kind && walletMeta(kind)) || DEV_MARK;

function WalletIcon({ className = 'h-4 w-4' }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden>
      <path d="M4 7.5A2.5 2.5 0 016.5 5H18a1 1 0 011 1v2M4 7.5V17a2 2 0 002 2h13a1 1 0 001-1v-3M4 7.5A1.5 1.5 0 005.5 9H19a1 1 0 011 1v2m0 0h-3.5a1.5 1.5 0 000 3H20" />
    </svg>
  );
}

function useCopy(): [boolean, (text: string) => void] {
  const [copied, setCopied] = useState(false);
  const copy = useCallback((text: string) => {
    void navigator.clipboard?.writeText(text).then(
      () => {
        setCopied(true);
        setTimeout(() => setCopied(false), 1500);
      },
      () => setCopied(false),
    );
  }, []);
  return [copied, copy];
}

/**
 * The list of wallets: detected ones connect, missing ones say how to get them. Used inside the
 * picker dialog and inline on console pages that need a wallet.
 */
export function WalletList() {
  const w = useWallet();
  const [mnemonic, setMnemonic] = useState('');
  const [mobile, setMobile] = useState(false);
  useEffect(() => setMobile(isMobileUa(navigator.userAgent)), []);
  const chainReady = Boolean(config.chain.rpc && config.chain.contract);
  const detected = new Map(w.providers.map((p) => [p.id, p]));
  const none = w.providers.length === 0;

  return (
    <div className="space-y-3">
      {!chainReady && (
        <p className="rounded-xl border border-amber-200 bg-amber-50 p-3 text-sm text-amber-800">This site is not configured for a chain, so a wallet cannot do anything here yet.</p>
      )}
      <ul className="space-y-2" aria-label="Wallets">
        {WALLETS.map((meta) => {
          const p = detected.get(meta.id);
          const waiting = w.pending === meta.id;
          if (p) {
            return (
              <li key={meta.id}>
                <button
                  type="button"
                  onClick={() => void w.connect(p)}
                  disabled={w.connecting}
                  aria-label={`Connect ${meta.name}`}
                  className="flex w-full items-center gap-3 rounded-xl border border-line bg-surface p-3 text-left transition-colors hover:border-brand/50 hover:bg-brand-soft/40 disabled:cursor-wait disabled:opacity-80"
                >
                  <Mark meta={meta} />
                  <span className="min-w-0 flex-1">
                    <span className="block text-sm font-semibold text-ink">{meta.name}</span>
                    <span className="block truncate text-xs text-muted">{waiting ? `Approve the request in ${meta.name}…` : meta.blurb}</span>
                  </span>
                  {waiting ? (
                    <span className="h-4 w-4 shrink-0 animate-spin rounded-full border-2 border-brand/30 border-t-brand" aria-label="Waiting for the wallet" />
                  ) : (
                    <span className="shrink-0 rounded-full bg-emerald-50 px-2 py-0.5 text-[11px] font-medium text-emerald-700 ring-1 ring-inset ring-emerald-200">Detected</span>
                  )}
                </button>
              </li>
            );
          }
          const app = mobile && meta.openInApp ? meta.openInApp(window.location.href) : null;
          if (app)
            return (
              <li key={meta.id}>
                <a
                  href={app}
                  aria-label={`Open this page in ${meta.name}`}
                  className="flex w-full items-center gap-3 rounded-xl border border-line bg-surface p-3 text-left transition-colors hover:border-brand/50 hover:bg-brand-soft/40"
                >
                  <Mark meta={meta} />
                  <span className="min-w-0 flex-1">
                    <span className="block text-sm font-semibold text-ink">{meta.name}</span>
                    <span className="block truncate text-xs text-muted">{meta.phoneNote}</span>
                  </span>
                  <svg viewBox="0 0 24 24" className="h-4 w-4 shrink-0 text-brand" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                    <path d="M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 01-1 1H5a1 1 0 01-1-1V7a1 1 0 011-1h5" />
                  </svg>
                </a>
              </li>
            );
          return (
            <li key={meta.id} className="flex items-center gap-3 rounded-xl border border-dashed border-line p-3">
              <span className="opacity-60">
                <Mark meta={meta} />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block text-sm font-medium text-ink-2">{meta.name}</span>
                <span className="block text-xs text-muted">{mobile ? meta.phoneNote : meta.desktopNote}</span>
              </span>
              {meta.installUrl && !mobile && (
                <a
                  href={meta.installUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="shrink-0 rounded-lg border border-line px-2.5 py-1 text-xs font-medium text-ink-2 hover:border-line-strong hover:text-ink"
                >
                  Install
                </a>
              )}
            </li>
          );
        })}
      </ul>

      {config.devSigner && (
        <details className="rounded-xl border border-amber-200 p-3" open={none}>
          <summary className="cursor-pointer text-sm text-amber-700">Devnet mnemonic signer</summary>
          <div className="mt-3 space-y-2">
            <Field label="Mnemonic" hint="Throwaway devnet keys only. Kept in memory, never stored.">
              <textarea
                className={`${inputCls} min-h-20 py-2 font-mono text-sm`}
                value={mnemonic}
                onChange={(e) => setMnemonic(e.target.value)}
                autoComplete="off"
                spellCheck={false}
                name="dev-mnemonic"
              />
            </Field>
            <Button variant="ghost" className="w-full" busy={w.pending === 'dev'} disabled={mnemonic.trim().split(/\s+/).length < 12} onClick={() => void w.connectDev(mnemonic)}>
              Use mnemonic
            </Button>
          </div>
        </details>
      )}

      <ErrorLine error={w.error} />
      <p className="text-center text-xs text-muted">Pentos never sees your recovery phrase.</p>
    </div>
  );
}

/** The wallet picker dialog. */
export function WalletPicker() {
  const w = useWallet();
  const titleId = useId();
  const panel = useRef<HTMLDivElement>(null);
  const { pickerOpen, closePicker } = w;

  useEffect(() => {
    if (!pickerOpen) return;
    const prev = document.activeElement as HTMLElement | null;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') closePicker();
      if (e.key === 'Tab' && panel.current) {
        // keep focus inside the dialog
        const f = panel.current.querySelectorAll<HTMLElement>('button:not([disabled]), a[href], textarea, summary');
        if (f.length === 0) return;
        const first = f[0]!;
        const lastEl = f[f.length - 1]!;
        if (e.shiftKey && document.activeElement === first) {
          e.preventDefault();
          lastEl.focus();
        } else if (!e.shiftKey && document.activeElement === lastEl) {
          e.preventDefault();
          first.focus();
        }
      }
    };
    document.addEventListener('keydown', onKey);
    const overflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    setTimeout(() => panel.current?.querySelector<HTMLElement>('button:not([disabled])')?.focus(), 0);
    return () => {
      document.removeEventListener('keydown', onKey);
      document.body.style.overflow = overflow;
      prev?.focus?.();
    };
  }, [pickerOpen, closePicker]);

  if (!pickerOpen) return null;
  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center sm:items-center sm:p-4">
      <div className="absolute inset-0 bg-ink/40 backdrop-blur-[2px]" onClick={closePicker} aria-hidden />
      <div
        ref={panel}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className="relative max-h-[90dvh] w-full overflow-y-auto rounded-t-2xl border border-line bg-surface p-5 shadow-xl sm:max-w-md sm:rounded-2xl"
      >
        <div className="mb-4 flex items-start justify-between gap-3">
          <div>
            <h2 id={titleId} className="text-lg font-semibold tracking-tight text-ink">
              {w.address ? 'Switch wallet' : 'Connect a wallet'}
            </h2>
          </div>
          <button type="button" onClick={closePicker} aria-label="Close" className="-m-1 rounded-lg p-1.5 text-muted hover:bg-canvas hover:text-ink">
            <svg viewBox="0 0 24 24" className="h-5 w-5" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" aria-hidden>
              <path d="M6 6l12 12M18 6L6 18" />
            </svg>
          </button>
        </div>
        <WalletList />
      </div>
    </div>
  );
}

function MeIdStatus() {
  const principal = usePrincipal();
  if (principal.loading && principal.data === undefined) return <span className="text-xs text-muted">Checking…</span>;
  if (principal.error) return <span className="text-xs text-muted">Unavailable</span>;
  return principal.data ? (
    <span className="inline-flex items-center gap-1 text-xs font-medium text-emerald-700">
      <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" /> Bound
    </span>
  ) : (
    <Link href="/console" className="text-xs font-medium text-brand hover:underline">
      Not bound: bind it
    </Link>
  );
}

/** The wallet control in the site header: Connect, or the connected account with its menu. */
export function WalletButton() {
  const w = useWallet();
  const [open, setOpen] = useState(false);
  const [copied, copy] = useCopy();
  const box = useRef<HTMLDivElement>(null);
  const menuId = useId();

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (box.current && !box.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);
  useEffect(() => {
    if (!w.address) setOpen(false);
  }, [w.address]);

  if (!w.address) {
    if (w.status === 'restoring') {
      return (
        <span className="inline-flex h-9 shrink-0 items-center gap-2 rounded-lg border border-line px-3 text-xs text-muted" aria-live="polite">
          <span className="h-3 w-3 animate-spin rounded-full border-2 border-line-strong border-t-brand" aria-hidden />
          <span className="max-[399px]:sr-only">Reconnecting</span>
        </span>
      );
    }
    return (
      <button
        type="button"
        onClick={w.openPicker}
        className="inline-flex h-9 shrink-0 items-center gap-2 rounded-lg bg-brand px-3 text-sm font-medium text-white hover:bg-brand-600"
        aria-label="Connect wallet"
      >
        <WalletIcon />
        <span className="max-[399px]:sr-only">Connect</span>
      </button>
    );
  }

  const meta = markFor(w.kind);
  const bal = w.balance === null ? '…' : `${trimDecimals(w.balance)} MEC`;
  return (
    <div ref={box} className="relative shrink-0">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        aria-controls={menuId}
        aria-haspopup="menu"
        className={`inline-flex h-9 items-center gap-2 rounded-lg border bg-surface pl-1.5 pr-2.5 text-sm transition-colors max-[479px]:gap-1 max-[479px]:pr-1.5 ${open ? 'border-brand/50' : 'border-line hover:border-line-strong'}`}
        title={w.address}
      >
        <Mark meta={meta} size={24} />
        <span className="hidden text-xs text-muted md:inline">{bal}</span>
        <span className="font-mono text-[13px] text-ink max-[479px]:sr-only" data-testid="header-address">
          {shortAddress(w.address, 5, 4)}
        </span>
        <svg viewBox="0 0 24 24" className={`h-3.5 w-3.5 text-muted transition-transform ${open ? 'rotate-180' : ''}`} fill="none" stroke="currentColor" strokeWidth={2} aria-hidden>
          <path d="M6 9l6 6 6-6" />
        </svg>
      </button>

      {open && (
        <div
          id={menuId}
          role="menu"
          aria-label="Wallet"
          className="absolute right-0 top-[calc(100%+8px)] z-40 w-[min(20rem,calc(100vw-2rem))] rounded-2xl border border-line bg-surface p-3 shadow-xl"
        >
          <div className="flex items-center gap-3 px-1">
            <Mark meta={meta} size={32} />
            <div className="min-w-0 flex-1">
              <p className="text-sm font-semibold text-ink">{w.walletName}</p>
              <p className="flex items-center gap-1.5 text-xs text-muted">
                <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" aria-hidden /> Connected to <span className="font-mono">{config.chain.chainId}</span>
              </p>
            </div>
          </div>

          <div className="mt-3 rounded-xl bg-canvas p-3">
            <p className="break-all font-mono text-xs leading-relaxed text-ink-2">{w.address}</p>
            <button type="button" role="menuitem" onClick={() => copy(w.address!)} className="mt-1.5 text-xs font-medium text-brand hover:underline">
              {copied ? 'Copied' : 'Copy address'}
            </button>
          </div>

          <dl className="mt-3 space-y-2 px-1 text-sm">
            <div className="flex items-center justify-between gap-2">
              <dt className="text-muted">Balance</dt>
              <dd className="font-medium text-ink">{bal}</dd>
            </div>
            <div className="flex items-center justify-between gap-2">
              <dt className="text-muted">ME ID</dt>
              <dd>
                <MeIdStatus />
              </dd>
            </div>
          </dl>
          {w.balance !== null && Number(w.balance) === 0 && (
            <a href={FAUCET_URL} target="_blank" rel="noreferrer" className="mt-2 block px-1 text-xs font-medium text-brand hover:underline">
              Get test MEC from the faucet
            </a>
          )}

          <div className="mt-3 grid gap-1 border-t border-line pt-2">
            <Link role="menuitem" href="/console" onClick={() => setOpen(false)} className="rounded-lg px-2 py-2 text-sm text-ink hover:bg-canvas">
              Open console
            </Link>
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setOpen(false);
                w.openPicker();
              }}
              className="rounded-lg px-2 py-2 text-left text-sm text-ink hover:bg-canvas"
            >
              Switch wallet
            </button>
            <button type="button" role="menuitem" onClick={w.disconnect} className="rounded-lg px-2 py-2 text-left text-sm text-rose-600 hover:bg-rose-50">
              Disconnect
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
