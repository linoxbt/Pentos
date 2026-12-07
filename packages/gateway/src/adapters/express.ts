import type { IncomingMessage, ServerResponse } from 'node:http';
import { DISCOVERY_PATH, type PentosContext, type PentosGuard } from '../guard';

type Req = IncomingMessage & {
  originalUrl?: string;
  body?: unknown;
  rawBody?: Buffer;
  _body?: boolean;
  pentos?: PentosContext;
};
type Next = (err?: unknown) => void;

function readRaw(req: Req): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function send(res: ServerResponse, status: number, headers: Record<string, string>, body: unknown) {
  for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);
  if (body == null) {
    res.statusCode = status;
    res.end();
    return;
  }
  const json = JSON.stringify(body);
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Content-Length', Buffer.byteLength(json));
  res.end(json);
}

/**
 * Express (or any connect-style) middleware. Mount it BEFORE body parsers:
 * it reads the raw bytes itself, verifies them, then sets req.body (JSON,
 * urlencoded or a Buffer) and marks the body as parsed so express.json()
 * does not try to read the stream again. req.rawBody keeps the exact bytes.
 */
export function pentosExpress(guard: PentosGuard) {
  return async (req: Req, res: ServerResponse, next: Next) => {
    try {
      const url = req.originalUrl ?? req.url ?? '/';
      if (req.method === 'GET' && url.split('?')[0] === DISCOVERY_PATH) {
        await guard.ready().catch(() => {});
        return send(res, 200, {}, guard.discovery());
      }
      let raw: Buffer;
      if (Buffer.isBuffer(req.rawBody)) raw = req.rawBody;
      else if (req._body || req.readableEnded) {
        if (Buffer.isBuffer(req.body)) raw = req.body;
        else return next(new Error('pentos: body already parsed; mount pentosExpress before body parsers'));
      } else raw = await readRaw(req);
      req.rawBody = raw;

      const out = await guard.handle({
        method: req.method ?? 'GET',
        url,
        header: (n) => {
          const v = req.headers[n.toLowerCase()];
          return Array.isArray(v) ? v[0] : v;
        },
        body: raw,
      });
      if (out.kind === 'respond') return send(res, out.status, out.headers, out.body);

      for (const [k, v] of Object.entries(out.headers)) res.setHeader(k, v);
      req.pentos = out.ctx;
      if (!req._body) {
        const type = String(req.headers['content-type'] ?? '');
        if (raw.length === 0) req.body = undefined;
        else if (/json/i.test(type)) {
          try {
            req.body = JSON.parse(raw.toString('utf8'));
          } catch {
            return send(res, 400, {}, { error: 'invalid_json' });
          }
        } else if (/x-www-form-urlencoded/i.test(type)) {
          req.body = Object.fromEntries(new URLSearchParams(raw.toString('utf8')));
        } else req.body = raw;
        req._body = true;
      }
      next();
    } catch (e) {
      next(e);
    }
  };
}
