import { EVENT, MODE_A_PER_KEY, mode, recordAttempt, takeTicket } from '@/lib/demo';
import { json, pentos, withHeaders } from '@/lib/http';

export const dynamic = 'force-dynamic';

/** POST /tickets: buy one ticket (spec 15). Mode A: X-Api-Key, 2 per key. Mode B: Pentos, 2 per human. */
export async function POST(req: Request): Promise<Response> {
  if (mode() === 'A') {
    const key = req.headers.get('x-api-key')?.trim();
    if (!key) return json(401, { error: 'missing_api_key', hint: 'Mode A: send X-Api-Key' });
    const t = await takeTicket(`key:${key}`, MODE_A_PER_KEY);
    recordAttempt(`key:${key}`, t.ok, t.ok ? 'ok' : t.reason);
    if (t.ok) return json(201, { ticket: t.sold, event: EVENT.name, remaining: EVENT.total - t.sold });
    return json(t.reason === 'sold_out' ? 409 : 429, { error: t.reason, remaining: Math.max(0, EVENT.total - t.sold) });
  }
  const r = await pentos(req);
  if ('response' in r) return r.response;
  const t = await takeTicket(`agent:${r.who}`, 0);
  recordAttempt(r.who, t.ok, t.ok ? 'ok' : t.reason);
  if (!t.ok) return withHeaders(json(409, { error: 'sold_out', remaining: 0 }), r.headers);
  return withHeaders(json(201, { ticket: t.sold, event: EVENT.name, remaining: EVENT.total - t.sold, human: r.ctx.didHash.slice(0, 8) }), r.headers);
}
