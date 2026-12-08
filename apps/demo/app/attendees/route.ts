import { mode } from '@/lib/demo';
import { json, pentos, withHeaders } from '@/lib/http';

export const dynamic = 'force-dynamic';

/**
 * GET /attendees needs scope attendees:read, which no swarm agent has. Three
 * scope_denied in 60 s from one agent make the gateway file a Report (swarm --scrape).
 */
export async function GET(req: Request): Promise<Response> {
  if (mode() === 'A') return json(403, { error: 'pentos_only' });
  const r = await pentos(req);
  if ('response' in r) return r.response;
  return withHeaders(json(200, { attendees: 'redacted' }), r.headers);
}
