import { adminOk, notConfiguredResponse, pushFeed, startKill, type FeedItem } from '@/lib/demo';
import { json } from '@/lib/http';

export const dynamic = 'force-dynamic';

const KINDS = new Set<FeedItem['kind']>(['pay', 'revert', 'revoke_all', 'report', 'receipt', 'bind', 'register', 'note']);

/**
 * POST /admin/event: the swarm posts tx hashes for the /live feed, and
 * {kill: {owner, tx, agoMs}} to start the kill-switch timer (agoMs: ms since its broadcast).
 */
export async function POST(req: Request): Promise<Response> {
  if (!adminOk(req)) return json(401, { error: 'unauthorized' });
  const off = notConfiguredResponse();
  if (off) return off;
  const b = (await req.json().catch(() => null)) as {
    kind?: string;
    text?: string;
    tx?: string;
    kill?: { owner?: string; tx?: string; startedAt?: number; agoMs?: number };
  } | null;
  if (!b) return json(400, { error: 'bad_json' });
  if (b.kill && typeof b.kill === 'object') {
    await startKill({ owner: b.kill.owner, tx: b.kill.tx, startedAt: b.kill.startedAt, agoMs: b.kill.agoMs, source: 'swarm' });
    return json(200, { ok: true });
  }
  if (!b.kind || !KINDS.has(b.kind as FeedItem['kind']) || typeof b.text !== 'string') return json(400, { error: 'bad_event' });
  await pushFeed({ kind: b.kind as FeedItem['kind'], text: b.text.slice(0, 200), tx: typeof b.tx === 'string' ? b.tx.slice(0, 80) : undefined });
  return json(200, { ok: true });
}
