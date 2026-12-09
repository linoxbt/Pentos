import { EVENT, MODE_A_PER_KEY, mode, notConfiguredResponse, recordAttempt, sold, takeTicket } from '@/lib/demo';
import { json, pentos, withHeaders } from '@/lib/http';

export const dynamic = 'force-dynamic';

/** POST /tickets: buy one ticket (spec 15). Mode A: X-Api-Key, 2 per key. Mode B: Pentos, 2 per human. */
export async function POST(req: Request): Promise<Response> {
  const off = notConfiguredResponse();
  if (off) return off;
  if ((await mode()) === 'A') {
    const key = req.headers.get('x-api-key')?.trim();
    if (!key) return json(401, { error: 'missing_api_key', hint: 'Mode A: send X-Api-Key' });
    if (key.length > 128) return json(400, { error: 'bad_api_key' });
    const t = await takeTicket(`key:${key}`, MODE_A_PER_KEY);
    await recordAttempt(`key:${key}`, t.ok, t.ok ? 'ok' : t.reason);
    if (t.ok) return json(201, { ticket: t.sold, event: EVENT.name, remaining: EVENT.total - t.sold });
    return json(t.reason === 'sold_out' ? 409 : 429, { error: t.reason, remaining: Math.max(0, EVENT.total - t.sold) });
  }
  // Sold out already: answer before the guard, so the human's quota is not charged for nothing.
  // (A request racing the last ticket can still be charged: the guard has no refund.)
  if ((await sold()) >= EVENT.total) return json(409, { error: 'sold_out', remaining: 0 });
  const r = await pentos(req);
  if ('response' in r) return r.response;
  const t = await takeTicket(`agent:${r.who}`, 0);
  const principal = r.ctx.didHash.slice(0, 8);
  await recordAttempt(r.who, t.ok, t.ok ? 'ok' : t.reason, { principal, owner: r.ctx.owner });
  if (!t.ok) return withHeaders(json(409, { error: 'sold_out', remaining: 0 }), r.headers);
  return withHeaders(json(201, { ticket: t.sold, event: EVENT.name, remaining: EVENT.total - t.sold, human: principal }), r.headers);
}
