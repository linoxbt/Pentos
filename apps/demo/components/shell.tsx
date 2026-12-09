'use client';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import type { ReactNode } from 'react';
import { config } from '@/lib/config';
import { shortKey } from '@/lib/msgs';
import { useWallet } from '@/lib/wallet';

const I = {
  bind: 'M9 12.5l2 2 4-4.5M12 3l7 3v5c0 4.5-3 8.2-7 10-4-1.8-7-5.5-7-10V6l7-3z',
  agents: 'M8 11a3 3 0 100-6 3 3 0 000 6zm8 0a2.5 2.5 0 100-5 2.5 2.5 0 000 5zM2.5 19c.6-3 2.8-5 5.5-5s4.9 2 5.5 5m1.5-4.6c.6-.3 1.3-.4 2-.4 2.3 0 4.2 1.6 4.8 4',
  allowance: 'M3 7.5A2.5 2.5 0 015.5 5h13A2.5 2.5 0 0121 7.5v9a2.5 2.5 0 01-2.5 2.5h-13A2.5 2.5 0 013 16.5v-9zM16 12h2M3 9h18',
  usage: 'M4 19V5m0 14h16M8 16v-4m4 4V8m4 8v-6',
  kill: 'M12 3v8m5.7-5.3a8 8 0 11-11.4 0',
};

const TABS = [
  { href: '/console', label: 'Bind', icon: I.bind },
  { href: '/console/agents', label: 'Agents', icon: I.agents },
  { href: '/console/allowance', label: 'Allowance', icon: I.allowance },
  { href: '/console/usage', label: 'Usage', icon: I.usage },
  { href: '/console/kill', label: 'Kill', icon: I.kill },
] as const;

function Icon({ d, className = '' }: { d: string; className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.7} strokeLinecap="round" strokeLinejoin="round" className={`h-[18px] w-[18px] ${className}`} aria-hidden>
      <path d={d} />
    </svg>
  );
}

export function Shell({ children }: { children: ReactNode }) {
  const path = usePathname() || '/console';
  const w = useWallet();
  const isActive = (href: string) => (href === '/console' ? path === '/console' || path === '/console/' : path.startsWith(href));
  const current = TABS.find((t) => isActive(t.href)) ?? TABS[0];
  const chainReady = Boolean(config.chain.rpc && config.chain.contract);
  return (
    <div className="mx-auto flex min-h-[calc(100dvh-3.5rem)] max-w-6xl lg:px-6 lg:py-6">
      {/* desktop sidebar */}
      <aside className="hidden w-52 shrink-0 lg:block">
        <nav aria-label="Console sections" className="sticky top-20 space-y-1">
          {TABS.map((t) => {
            const active = isActive(t.href);
            const kill = t.href === '/console/kill';
            return (
              <Link
                key={t.href}
                href={t.href}
                aria-current={active ? 'page' : undefined}
                className={`flex items-center gap-3 rounded-xl px-3 py-2 text-sm transition-colors ${
                  active ? (kill ? 'bg-rose-50 text-rose-700 ring-1 ring-rose-200' : 'bg-surface text-ink shadow-sm ring-1 ring-line') : kill ? 'text-rose-600 hover:bg-rose-50' : 'text-muted hover:bg-surface hover:text-ink'
                }`}
              >
                <Icon d={t.icon} className={active && !kill ? 'text-brand' : ''} />
                {t.label}
              </Link>
            );
          })}
        </nav>
      </aside>

      <div className="flex min-w-0 flex-1 flex-col lg:ml-6 lg:overflow-hidden lg:rounded-2xl lg:border lg:border-line lg:bg-surface lg:shadow-[0_1px_3px_rgb(14_17_22/0.05)]">
        <div className="sticky top-14 z-20 flex items-center justify-between gap-2 border-b border-line bg-surface/90 px-4 py-2.5 backdrop-blur lg:static lg:px-6 lg:py-3.5">
          <div className="flex min-w-0 items-center gap-2 text-sm">
            <span className="font-semibold text-ink">Console</span>
            <span className="text-muted" aria-hidden>/</span>
            <span className="truncate font-mono text-[13px] text-muted">{current.label.toLowerCase()}</span>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <span className="hidden items-center gap-1.5 rounded-full border border-line px-2.5 py-1 text-xs text-ink-2 sm:inline-flex">
              <span className={`h-1.5 w-1.5 rounded-full ${chainReady ? 'bg-emerald-500' : 'bg-amber-400'}`} />
              {config.chain.chainId}
            </span>
            {w.address && (
              <button
                onClick={w.disconnect}
                className="flex items-center gap-2 whitespace-nowrap rounded-full border border-line bg-surface px-3 py-1 text-xs hover:border-line-strong"
                title={`Disconnect ${w.address}`}
                aria-label="Disconnect wallet"
              >
                <span className="hidden text-muted sm:inline">{w.walletName}</span>
                <span className="font-mono text-ink" data-testid="header-address">
                  {shortKey(w.address, 8)}
                </span>
              </button>
            )}
          </div>
        </div>
        <main className="mx-auto w-full max-w-2xl flex-1 space-y-4 px-4 py-5 pb-28 lg:px-6 lg:pb-8">
          {!chainReady && (
            <div className="rounded-xl border border-amber-200 bg-amber-50 p-3 text-sm text-amber-800" data-testid="no-chain">
              Not connected to a chain yet: the ME testnet deployment is pending, so binding, agents, payments and the kill
              switch can&apos;t be used here. Everything has been run end to end on a local devnet (see the README).
            </div>
          )}
          {children}
        </main>
      </div>

      {/* phone tab bar */}
      <nav aria-label="Console" className="fixed inset-x-0 bottom-0 z-10 border-t border-line bg-surface/95 backdrop-blur lg:hidden">
        <ul className="mx-auto grid max-w-md grid-cols-5">
          {TABS.map((t) => {
            const active = isActive(t.href);
            const kill = t.href === '/console/kill';
            return (
              <li key={t.href}>
                <Link
                  href={t.href}
                  className={`flex min-h-14 flex-col items-center justify-center gap-0.5 text-[11px] font-medium ${kill ? 'text-rose-600' : active ? 'text-brand' : 'text-muted'}`}
                  aria-current={active ? 'page' : undefined}
                >
                  <Icon d={t.icon} />
                  {t.label}
                </Link>
              </li>
            );
          })}
        </ul>
      </nav>
    </div>
  );
}
