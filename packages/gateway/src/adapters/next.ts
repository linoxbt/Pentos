import type { PentosContext, PentosGuard } from '../guard';
import { guardFetchRequest, withHeaders } from './web';

export type PentosRequest = Request & { pentos: PentosContext };
type Handler<C> = (req: PentosRequest, ctx: C) => Response | Promise<Response>;

/**
 * Next.js App Router route handler wrapper (spec 11.9):
 *   export const POST = withPentos(handler, guard)
 * The handler reads req.pentos; req.json()/req.text() still work because the
 * request is rebuilt from the exact bytes that were verified.
 */
export function withPentos<C = unknown>(handler: Handler<C>, guard: PentosGuard) {
  return async (req: Request, ctx: C): Promise<Response> => {
    const r = await guardFetchRequest(guard, req);
    if ('response' in r) return r.response;
    const pr = Object.assign(r.request, { pentos: r.ctx }) as PentosRequest;
    return withHeaders(await handler(pr, ctx), r.headers);
  };
}

/** app/.well-known/pentos.json/route.ts: export const GET = pentosDiscovery(guard) */
export function pentosDiscovery(guard: PentosGuard) {
  return async (): Promise<Response> => {
    await guard.ready().catch(() => {});
    return Response.json(guard.discovery());
  };
}
