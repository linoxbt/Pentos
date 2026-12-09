import { guardOr503, pentos } from '@/lib/http';
import { guardFetchRequest, PUBLIC_HEADERS } from '@pentos/gateway';

export const dynamic = 'force-dynamic';

/** The console reads these cross-origin; keep the CORS header on 503s too. */
function withCors(res: Response): Response {
  for (const [k, v] of Object.entries(PUBLIC_HEADERS)) res.headers.set(k, v);
  return res;
}

/** Public reads: /pentos/v1/proof/{epoch}/{did_hash} and /pentos/v1/human/{did_hash}. */
export async function GET(req: Request): Promise<Response> {
  const gd = await guardOr503();
  if (gd instanceof Response) return withCors(gd);
  const r = await guardFetchRequest(gd, req);
  return 'response' in r ? r.response : withCors(Response.json({ error: 'not_found' }, { status: 404 }));
}

/** HEAD /pentos/v1/quota: the signed quota probe (consumes nothing). Also feeds the kill-switch timer. */
export async function HEAD(req: Request): Promise<Response> {
  const r = await pentos(req);
  return 'response' in r ? r.response : new Response(null, { status: 204 });
}
