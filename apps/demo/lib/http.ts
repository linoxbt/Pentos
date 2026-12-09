import { ERROR_HEADER, guardFetchRequest, withHeaders, type PentosContext, type PentosGuard } from '@pentos/gateway';
import { PENTOS_HEADERS } from '@pentos/shared';
import { guardAvailable, notConfiguredResponse, ready, recordAttempt } from './demo';

export const json = (status: number, body: unknown, headers?: Record<string, string>) => Response.json(body, { status, headers });

/**
 * The booted guard, or a clean 503. Without a chain the answer is not_configured;
 * when the boot check fails, the reason goes to the server log only.
 */
export async function guardOr503(): Promise<PentosGuard | Response> {
  if (!guardAvailable()) {
    return json(503, {
      error: 'not_configured',
      message: 'This deployment is not connected to a Pentos chain yet, so Pentos endpoints are unavailable. /.well-known/pentos.json shows the policy it will enforce.',
    });
  }
  try {
    return await ready();
  } catch (e) {
    console.error('[ticketdrop] Pentos gateway not ready:', (e as Error).message);
    return json(503, { error: 'gateway_unavailable', message: 'The Pentos gateway could not start (chain unreachable or policy check failed). Try again shortly.' });
  }
}

/**
 * Run the Pentos guard and record the outcome for /live. Returns the refusal
 * response, or the forwarded request plus headers to copy onto the handler's response.
 */
export type Passed = { request: Request; ctx: PentosContext; headers: Record<string, string>; who: string; guard: PentosGuard };
export type Guarded = { response: Response } | Passed;

export async function pentos(req: Request): Promise<Guarded> {
  const off = notConfiguredResponse();
  if (off) return { response: off };
  const gd = await guardOr503();
  if (gd instanceof Response) return { response: gd };
  const who = req.headers.get(PENTOS_HEADERS.agent)?.trim().toLowerCase().slice(0, 80) ?? '';
  const r = await guardFetchRequest(gd, req);
  if ('response' in r) {
    if (!who) return { response: r.response };
    const code = r.response.headers.get(ERROR_HEADER);
    if (code) {
      // the gateway names the principal only after the signature verified against a registered agent
      const body = (await r.response
        .clone()
        .json()
        .catch(() => null)) as { principal?: string } | null;
      await recordAttempt(who, false, code, { principal: body?.principal });
    } else if (r.response.status < 400) {
      await recordAttempt(who, true, 'active', { principal: r.response.headers.get(PENTOS_HEADERS.principal) });
    }
    return { response: r.response };
  }
  return { ...r, who, guard: gd };
}

/**
 * Run the route's handler for a request the guard let through, then settle the
 * charge: a 5xx (or a throw) refunds the human's quota. Adds the Pentos headers.
 */
export async function serve(r: Passed, handler: () => Response | Promise<Response>): Promise<Response> {
  let res: Response;
  try {
    res = await handler();
  } catch (e) {
    console.error('[ticketdrop] handler failed:', (e as Error).message);
    res = json(500, { error: 'internal' });
  }
  await r.guard.settle(r.ctx, res.status);
  return withHeaders(res, r.headers);
}

export { withHeaders };
