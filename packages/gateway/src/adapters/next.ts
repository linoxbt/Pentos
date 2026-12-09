import type { PentosContext, PentosGuard } from '../guard';
import { guardFetchRequest, withHeaders, type GuardFetchOptions } from './web';

export type PentosRequest = Request & { pentos: PentosContext };
type Handler<C> = (req: PentosRequest, ctx: C) => Response | Promise<Response>;

/**
 * Next.js App Router route handler wrapper (spec 11.9):
 *   export const POST = withPentos(handler, guard)
 * The handler reads req.pentos; req.json()/req.text() still work because the
 * request is rebuilt from the exact bytes that were verified. A 5xx answer (or
 * a throw) refunds the request's quota.
 */
export function withPentos<C = unknown>(handler: Handler<C>, guard: PentosGuard, opts: GuardFetchOptions = {}) {
  return async (req: Request, ctx: C): Promise<Response> => {
    const r = await guardFetchRequest(guard, req, opts);
    if ('response' in r) return r.response;
    const pr = Object.assign(r.request, { pentos: r.ctx }) as PentosRequest;
    let res: Response;
    try {
      res = await handler(pr, ctx);
    } catch (e) {
      await guard.settle(r.ctx, 500);
      throw e;
    }
    await guard.settle(r.ctx, res.status);
    return withHeaders(res, r.headers);
  };
}

/** app/.well-known/pentos.json/route.ts: export const GET = pentosDiscovery(guard) */
export function pentosDiscovery(guard: PentosGuard) {
  return async (): Promise<Response> => {
    await guard.ready().catch(() => {});
    return Response.json(guard.discovery(), { headers: { 'cache-control': 'public, max-age=60' } });
  };
}
