'use client';
import { useEffect, useState } from 'react';

export interface TocGroup {
  title: string;
  items: ReadonlyArray<{ id: string; label: string }>;
}

/** Highlights the section currently in view. */
function useActiveId(ids: string[]): string {
  const [active, setActive] = useState(ids[0] ?? '');
  useEffect(() => {
    const els = ids.map((id) => document.getElementById(id)).filter((e): e is HTMLElement => e !== null);
    if (els.length === 0) return;
    const onScroll = () => {
      // the last section whose top has passed the line just under the sticky nav
      const line = 120;
      let current = els[0]?.id ?? '';
      for (const el of els) {
        if (el.getBoundingClientRect().top - line <= 0) current = el.id;
        else break;
      }
      setActive(current);
    };
    onScroll();
    window.addEventListener('scroll', onScroll, { passive: true });
    window.addEventListener('hashchange', onScroll);
    return () => {
      window.removeEventListener('scroll', onScroll);
      window.removeEventListener('hashchange', onScroll);
    };
  }, [ids]);
  return active;
}

function Links({ groups, active, onPick }: { groups: readonly TocGroup[]; active: string; onPick?: () => void }) {
  return (
    <div className="space-y-6">
      {groups.map((g) => (
        <div key={g.title}>
          <div className="px-3 font-mono text-[11px] tracking-wider text-faint uppercase">{g.title}</div>
          <ul className="mt-2 space-y-0.5">
            {g.items.map((it) => (
              <li key={it.id}>
                <a
                  href={`#${it.id}`}
                  onClick={onPick}
                  aria-current={active === it.id ? 'location' : undefined}
                  className={`block rounded-lg px-3 py-1.5 text-sm transition-colors ${
                    active === it.id ? 'bg-brand-soft font-medium text-brand' : 'text-muted hover:bg-canvas hover:text-ink'
                  }`}
                >
                  {it.label}
                </a>
              </li>
            ))}
          </ul>
        </div>
      ))}
    </div>
  );
}

/** Sticky sidebar on large screens; a collapsible "On this page" menu on phones. */
export function DocsToc({ groups }: { groups: readonly TocGroup[] }) {
  const ids = groups.flatMap((g) => g.items.map((i) => i.id));
  const active = useActiveId(ids);
  const [open, setOpen] = useState(false);
  const activeLabel = groups.flatMap((g) => g.items).find((i) => i.id === active)?.label ?? 'Contents';
  return (
    <>
      <div className="sticky top-14 z-20 -mx-4 border-b border-line bg-surface/95 px-4 py-2 backdrop-blur-md lg:hidden">
        <button
          type="button"
          onClick={() => setOpen((o) => !o)}
          aria-expanded={open}
          aria-controls="docs-toc-mobile"
          className="flex w-full items-center justify-between rounded-lg border border-line bg-surface px-3 py-2 text-sm text-ink"
        >
          <span>
            <span className="text-muted">On this page: </span>
            {activeLabel}
          </span>
          <span className={`text-faint transition-transform ${open ? 'rotate-180' : ''}`} aria-hidden>
            ▾
          </span>
        </button>
        {open && (
          <nav id="docs-toc-mobile" aria-label="Documentation" className="mt-2 max-h-[65vh] overflow-y-auto rounded-xl border border-line bg-surface p-3 shadow-lg">
            <Links groups={groups} active={active} onPick={() => setOpen(false)} />
          </nav>
        )}
      </div>
      <nav aria-label="Documentation" className="sticky top-20 hidden max-h-[calc(100vh-6rem)] overflow-y-auto pb-10 lg:block">
        <Links groups={groups} active={active} />
      </nav>
    </>
  );
}
