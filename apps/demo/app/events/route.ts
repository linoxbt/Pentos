import { EVENT, mode, sold } from '@/lib/demo';
import { json } from '@/lib/http';

export const dynamic = 'force-dynamic';

/** GET /events: the one event and its remaining tickets. Public. */
export async function GET(): Promise<Response> {
  const n = await sold();
  return json(200, { events: [{ ...EVENT, sold: n, remaining: Math.max(0, EVENT.total - n) }], mode: await mode() }, { 'access-control-allow-origin': '*' });
}
