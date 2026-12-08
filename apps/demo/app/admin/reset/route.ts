import { adminOk, reset } from '@/lib/demo';
import { json } from '@/lib/http';

export const dynamic = 'force-dynamic';

/** POST /admin/reset {mode?: "A"|"B"}: 20 tickets again, quota keys cleared. Bearer DEMO_ADMIN_TOKEN. */
export async function POST(req: Request): Promise<Response> {
  if (!adminOk(req)) return json(401, { error: 'unauthorized' });
  const body = (await req.json().catch(() => ({}))) as { mode?: string };
  const next = body.mode === 'A' || body.mode === 'B' ? body.mode : undefined;
  return json(200, await reset(next));
}
