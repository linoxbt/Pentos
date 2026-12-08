import { ERROR_HEADER, guardFetchRequest, withHeaders, type PentosContext, type PentosGuard } from '@pentos/gateway';
import { PENTOS_HEADERS } from '@pentos/shared';
import { ready, recordAttempt } from './demo';

export const json = (status: number, body: unknown, headers?: Record<string, string>) => Response.json(body, { status, headers });

export async function guardOr503(): Promise<PentosGuard | Response> {
  try {
    return await ready();
  } catch (e) {
    return json(503, { error: 'gateway_unavailable', detail: (e as Error).message.slice(0, 300) });
  }
}

/**
 * Run the Pentos guard and record the outcome for /live. Returns the refusal
 * response, or the forwarded request plus headers to copy onto the handler's response.
 */
export type Guarded = { response: Response } | { request: Request; ctx: PentosContext; headers: Record<string, string>; who: string };

export async function pentos(req: Request): Promise<Guarded> {
  const gd = await guardOr503();
  if (gd instanceof Response) return { response: gd };
  const who = req.headers.get(PENTOS_HEADERS.agent)?.toLowerCase() ?? 'unsigned';
  const r = await guardFetchRequest(gd, req);
  if ('response' in r) {
    const code = r.response.headers.get(ERROR_HEADER);
    if (code) recordAttempt(who, false, code);
    else if (r.response.status < 400 && who !== 'unsigned') recordAttempt(who, true, 'active');
    return { response: r.response };
  }
  return { ...r, who };
}

export { withHeaders };
