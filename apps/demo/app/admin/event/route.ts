import { adminOk, pushFeed, startKill, type FeedItem } from '@/lib/demo';
import { json } from '@/lib/http';

export const dynamic = 'force-dynamic';

const KINDS = new Set<FeedItem['kind']>(['pay', 'revert', 'revoke_all', 'report', 'receipt', 'bind', 'register', 'note']);

/** POST /admin/event: the swarm posts tx hashes for the /live feed, and {kill} to start the kill-switch timer. */
export async function POST(req: Request): Promise<Response> {
  if (!adminOk(req)) return json(401, { error: 'unauthorized' });
  const b = (await req.json().catch(() => null)) as { kind?: string; text?: string; tx?: string; kill?: { owner?: string; tx?: string; startedAt?: number } } | null;
  if (!b) return json(400, { error: 'bad_json' });
  if (b.kill) {
    startKill(b.kill);
    return json(200, { ok: true });
  }
  if (!b.kind || !KINDS.has(b.kind as FeedItem['kind']) || typeof b.text !== 'string') return json(400, { error: 'bad_event' });
  pushFeed({ kind: b.kind as FeedItem['kind'], text: b.text.slice(0, 200), tx: typeof b.tx === 'string' ? b.tx.slice(0, 80) : undefined });
  return json(200, { ok: true });
}
