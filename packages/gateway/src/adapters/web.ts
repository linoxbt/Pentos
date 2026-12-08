import { PUBLIC_HEADERS, type PentosContext, type PentosGuard } from '../guard';

/**
 * Fetch-API adapter (Next.js App Router, Hono, Bun, Deno, workers).
 * Reads the raw body once, runs the guard, and either returns the error
 * Response or a fresh Request carrying the same bytes for the handler.
 */
export async function guardFetchRequest(
  guard: PentosGuard,
  request: Request,
): Promise<{ response: Response } | { request: Request; ctx: PentosContext; headers: Record<string, string> }> {
  const url = new URL(request.url);
  const pub = await guard.publicRoute(request.method, url.pathname);
  if (pub) return { response: Response.json(pub.body, { status: pub.status, headers: PUBLIC_HEADERS }) };
  const hasBody = request.method !== 'GET' && request.method !== 'HEAD';
  const body = hasBody ? new Uint8Array(await request.arrayBuffer()) : null;
  const out = await guard.handle({
    method: request.method,
    url: url.pathname + url.search,
    header: (n) => request.headers.get(n) ?? undefined,
    body,
  });
  if (out.kind === 'respond') {
    const init = { status: out.status, headers: out.headers };
    return { response: out.body ? Response.json(out.body, init) : new Response(null, init) };
  }
  const forwarded = new Request(request.url, {
    method: request.method,
    headers: request.headers,
    body: body && body.length ? body : undefined,
  });
  return { request: forwarded, ctx: out.ctx, headers: out.headers };
}

/** Copy the guard's response headers onto a handler Response. */
export function withHeaders(res: Response, headers: Record<string, string>): Response {
  const out = new Response(res.body, res);
  for (const [k, v] of Object.entries(headers)) out.headers.set(k, v);
  return out;
}
