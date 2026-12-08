'use client';
import Link from 'next/link';
import { usePathname } from 'next/navigation';

const LINKS = [
  { href: '/', label: 'Home' },
  { href: '/console', label: 'Console' },
  { href: '/ticketdrop', label: 'TicketDrop' },
  { href: '/live', label: 'Live' },
] as const;

/** One navigation bar for the whole app, on every page. */
export function SiteNav() {
  const path = usePathname() || '/';
  const isActive = (href: string) => (href === '/' ? path === '/' : path === href || path.startsWith(`${href}/`));
  return (
    <header className="sticky top-0 z-30 h-12 border-b border-neutral-900 bg-neutral-950/90 backdrop-blur">
      <div className="flex h-full items-center gap-2 px-3 sm:gap-4 sm:px-6">
        <Link href="/" className="text-base font-semibold tracking-tight text-neutral-50">
          Pentos
        </Link>
        <nav className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto" aria-label="Main">
          {LINKS.map((l) => (
            <Link
              key={l.href}
              href={l.href}
              aria-current={isActive(l.href) ? 'page' : undefined}
              className={`shrink-0 rounded-lg px-2 py-1.5 text-sm sm:px-2.5 ${isActive(l.href) ? 'bg-neutral-800 text-neutral-50' : 'text-neutral-400 hover:text-neutral-100'}`}
            >
              {l.label}
            </Link>
          ))}
        </nav>
        <a href="https://github.com/linoxbt/Pentos" className="hidden shrink-0 text-sm text-neutral-500 hover:text-neutral-200 sm:block">
          GitHub
        </a>
      </div>
    </header>
  );
}
