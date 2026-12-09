/**
 * One explorer link format for the console, /live and the swarm. The template may
 * contain {hash} (replaced) or end where the hash goes (appended), so both
 * NEXT_PUBLIC_PENTOS_EXPLORER_TX=https://x/tx/{hash} and PENTOS_EXPLORER_TX_URL=https://x/tx/ work.
 */
export function explorerTxUrl(template: string | undefined, hash: string): string | null {
  const t = (template ?? '').trim();
  if (!t || !hash) return null;
  return t.includes('{hash}') ? t.replaceAll('{hash}', hash) : `${t}${hash}`;
}
