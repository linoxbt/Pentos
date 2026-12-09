import { adminOk, notConfiguredResponse, reset } from '@/lib/demo';
import { json } from '@/lib/http';

export const dynamic = 'force-dynamic';

/**
 * POST /admin/reset {mode?: "A"|"B", apiKeys?: string[], agents?: string[]}: 20 tickets again,
 * quota keys and the /live grid cleared. apiKeys / agents list the keys this run uses: only they
 * (and agents whose signature the gateway verified) appear on the grid. Bearer DEMO_ADMIN_TOKEN.
 */
export async function POST(req: Request): Promise<Response> {
  if (!adminOk(req)) return json(401, { error: 'unauthorized' });
  const off = notConfiguredResponse();
  if (off) return off;
  const body = (await req.json().catch(() => ({}))) as { mode?: string; apiKeys?: unknown; agents?: unknown };
  const next = body.mode === 'A' || body.mode === 'B' ? body.mode : undefined;
  return json(200, await reset({ mode: next, apiKeys: body.apiKeys, agents: body.agents }));
}
