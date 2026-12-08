'use client';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import type { ReactNode } from 'react';
import { config } from '@/lib/config';
import { shortKey } from '@/lib/msgs';
import { useWallet } from '@/lib/wallet';

const TABS = [
  { href: '/console', label: 'Bind' },
  { href: '/console/agents', label: 'Agents' },
  { href: '/console/allowance', label: 'Allowance' },
  { href: '/console/usage', label: 'Usage' },
  { href: '/console/kill', label: 'Kill' },
] as const;

export function Shell({ children }: { children: ReactNode }) {
  const path = usePathname();
  const w = useWallet();
  return (
    <div className="mx-auto flex min-h-dvh max-w-md flex-col">
      <header className="sticky top-0 z-10 flex items-center justify-between gap-2 border-b border-neutral-900 bg-neutral-950/90 px-4 py-3 backdrop-blur">
        <Link href="/" className="text-lg font-semibold tracking-tight" title="Pentos home">
          Pentos <span className="text-sm font-normal text-neutral-500">console</span>
        </Link>
        {w.address ? (
          <button onClick={w.disconnect} className="flex items-center gap-2 rounded-full border border-neutral-800 px-3 py-1.5 text-xs" title="Disconnect">
            <span className="text-neutral-500">{w.walletName}</span>
            <span className="font-mono" data-testid="header-address">
              {shortKey(w.address, 8)}
            </span>
          </button>
        ) : (
          <span className="text-xs text-neutral-500">{config.chain.chainId}</span>
        )}
      </header>
      <main className="flex-1 space-y-4 px-4 py-4 pb-28">
        {(!config.chain.rpc || !config.chain.contract) && (
          <div className="rounded-xl border border-amber-700/60 bg-amber-950/40 p-3 text-sm text-amber-200" data-testid="no-chain">
            Not connected to a chain yet: the ME testnet deployment is pending, so binding, agents, payments and the kill
            switch can&apos;t be used here. Everything has been run end to end on a local devnet (see the README).
          </div>
        )}
        {children}
      </main>
      <nav className="fixed inset-x-0 bottom-0 z-10 border-t border-neutral-900 bg-neutral-950/95 backdrop-blur">
        <ul className="mx-auto grid max-w-md grid-cols-5">
          {TABS.map((t) => {
            const active = t.href === '/console' ? path === '/console' || path === '/console/' : path.startsWith(t.href);
            return (
              <li key={t.href}>
                <Link
                  href={t.href}
                  className={`flex min-h-14 items-center justify-center text-xs font-medium ${active ? 'text-neutral-50' : 'text-neutral-500'} ${t.href === '/console/kill' ? 'text-red-400' : ''}`}
                  aria-current={active ? 'page' : undefined}
                >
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
