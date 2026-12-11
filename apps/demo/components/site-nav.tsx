'use client';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { PentosMark } from './logo';
import { WalletButton } from './wallet';

const LINKS = [
  { href: '/', label: 'Overview' },
  { href: '/console', label: 'Console' },
  { href: '/ticketdrop', label: 'TicketDrop' },
  { href: '/live', label: 'Live' },
  { href: '/docs', label: 'Docs' },
] as const;

/** One navigation bar for the whole app, on every page. */
export function SiteNav() {
  const path = usePathname() || '/';
  const isActive = (href: string) => (href === '/' ? path === '/' : path === href || path.startsWith(`${href}/`));
  return (
    <header className="sticky top-0 z-30 h-14 border-b border-line bg-surface/85 backdrop-blur-md">
      <div className="mx-auto flex h-full max-w-6xl items-center gap-3 px-4 max-[359px]:gap-2 max-[359px]:px-3 sm:px-6">
        <Link href="/" className="flex shrink-0 items-center gap-2 text-ink" aria-label="Pentos home">
          <PentosMark className="h-6 w-6 text-brand" />
          <span className="text-[17px] font-semibold tracking-tight max-[479px]:hidden">Pentos</span>
        </Link>
        <nav className="flex min-w-0 flex-1 items-center overflow-x-auto min-[400px]:gap-0.5 sm:justify-center sm:gap-1" aria-label="Main">
          {LINKS.map((l) => (
            <Link
              key={l.href}
              href={l.href}
              aria-current={isActive(l.href) ? 'page' : undefined}
              className={`shrink-0 rounded-lg px-1.5 py-1.5 text-[13px] transition-colors max-[359px]:px-1 max-[359px]:text-[12px] min-[480px]:px-2 sm:px-3 sm:text-sm ${
                // on phones the logo is the way home, which leaves room for the wallet button
                l.href === '/' ? 'max-[479px]:hidden ' : ''
              }${
                isActive(l.href) ? 'font-medium text-ink' : 'text-muted hover:text-ink'
              }`}
            >
              {l.label}
            </Link>
          ))}
        </nav>
        <a href="https://github.com/linoxbt/Pentos" className="hidden shrink-0 text-sm text-muted hover:text-ink md:block">
          GitHub
        </a>
        <WalletButton />
      </div>
    </header>
  );
}
