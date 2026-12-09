import { PUBLIC_HEADERS, REQUEST_ID_HEADER, type GuardOutcome, type PentosContext, type PentosGuard } from '../guard';
import { requestIdFrom } from '../log';

export interface GuardFetchOptions {
  /** body cap before auth, default guard.maxBodyBytes (1 MiB): 413 above it */
  maxBodyBytes?: number;
}

/** Read at most `max` bytes; null when the body is larger (the stream is cancelled). */
export async function readBodyCapped(request: Request, max: number): Promise<Uint8Array | null> {
  const declared = Number(request.headers.get('content-length') ?? NaN);
  if (Number.isFinite(declared) && declared > max) {
    await request.body?.cancel().catch(() => {});
    return null;
  }
  if (!request.body) return new Uint8Array();
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(size);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return out;
}

function toResponse(out: Extract<GuardOutcome, { kind: 'respond' }>): Response {
  const init = { status: out.status, headers: out.headers };
  return out.body ? Response.json(out.body, init) : new Response(null, init);
}

/**
 * Fetch-API adapter (Next.js App Router, Hono, Bun, Deno, workers).
 * Checks the headers and timestamp, reads the raw body once (capped), runs the
 * guard, and either returns the error Response or a fresh Request carrying the
 * same bytes for the handler. GET and HEAD must not carry a body (the SDK never
 * sends one): such requests get 400 body_not_allowed. Call guard.settle(ctx,
 * status) with the handler's status so a 5xx refunds the quota (withPentos does).
 */
export async function guardFetchRequest(
  guard: PentosGuard,
  request: Request,
  opts: GuardFetchOptions = {},
): Promise<{ response: Response } | { request: Request; ctx: PentosContext; headers: Record<string, string> }> {
  const url = new URL(request.url);
  const pub = await guard.publicRoute(request.method, url.pathname);
  if (pub) return { response: Response.json(pub.body, { status: pub.status, headers: pub.headers ?? PUBLIC_HEADERS }) };
  const header = (n: string) => request.headers.get(n) ?? undefined;
  const target = url.pathname + url.search;
  const pre = guard.preflight({ method: request.method, url: target, header });
  if (pre && pre.kind === 'respond') return { response: toResponse(pre) };
  const rid = { [REQUEST_ID_HEADER]: requestIdFrom(header(REQUEST_ID_HEADER)) };
  const max = opts.maxBodyBytes ?? guard.maxBodyBytes;
  const bytes = await readBodyCapped(request, max);
  if (!bytes) return { response: Response.json({ error: 'payload_too_large', max_bytes: max }, { status: 413, headers: rid }) };
  const noBody = request.method === 'GET' || request.method === 'HEAD';
  if (noBody && bytes.length) {
    return { response: Response.json({ error: 'body_not_allowed', detail: `${request.method} must not carry a body` }, { status: 400, headers: rid }) };
  }
  const body = noBody ? null : bytes;
  const out = await guard.handle({ method: request.method, url: target, header, body });
  if (out.kind === 'respond') return { response: toResponse(out) };
  const forwarded = new Request(request.url, {
    method: request.method,
    headers: request.headers,
    body: body && body.length ? (body as BodyInit) : undefined,
  });
  return { request: forwarded, ctx: out.ctx, headers: out.headers };
}

/** Copy the guard's response headers onto a handler Response. */
export function withHeaders(res: Response, headers: Record<string, string>): Response {
  const out = new Response(res.body, res);
  for (const [k, v] of Object.entries(headers)) out.headers.set(k, v);
  return out;
}
