import type { IncomingMessage, ServerResponse } from 'node:http';
import { PUBLIC_HEADERS, REQUEST_ID_HEADER, type PentosContext, type PentosGuard } from '../guard';
import { requestIdFrom } from '../log';

type Req = IncomingMessage & {
  originalUrl?: string;
  body?: unknown;
  rawBody?: Buffer;
  _body?: boolean;
  pentos?: PentosContext;
};
type Next = (err?: unknown) => void;

export interface PentosExpressOptions {
  /** body cap before auth, default guard.maxBodyBytes (1 MiB): 413 above it */
  maxBodyBytes?: number;
}

/** Read the body, stopping (null) as soon as it exceeds `max` bytes. */
function readRaw(req: Req, max: number): Promise<Buffer | null> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const cleanup = () => {
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('error', onError);
    };
    const onData = (c: Buffer) => {
      size += c.length;
      if (size > max) {
        cleanup();
        req.pause();
        resolve(null);
        return;
      }
      chunks.push(c);
    };
    const onEnd = () => {
      cleanup();
      resolve(Buffer.concat(chunks));
    };
    const onError = (e: Error) => {
      cleanup();
      reject(e);
    };
    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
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
 * it checks the Pentos headers and timestamp, reads the raw bytes itself (at
 * most maxBodyBytes, else 413), verifies them, then sets req.body (JSON,
 * urlencoded or a Buffer) and marks the body as parsed so express.json() does
 * not try to read the stream again. req.rawBody keeps the exact bytes. GET and
 * HEAD must not carry a body (400). A 5xx response refunds the request's quota.
 */
export function pentosExpress(guard: PentosGuard, opts: PentosExpressOptions = {}) {
  const max = opts.maxBodyBytes ?? guard.maxBodyBytes;
  return async (req: Req, res: ServerResponse, next: Next) => {
    try {
      const method = req.method ?? 'GET';
      const url = req.originalUrl ?? req.url ?? '/';
      const pub = await guard.publicRoute(method, url);
      if (pub) return send(res, pub.status, pub.headers ?? PUBLIC_HEADERS, pub.body);
      const header = (n: string) => {
        const v = req.headers[n.toLowerCase()];
        return Array.isArray(v) ? v[0] : v;
      };

      // cheap checks before touching the body
      const pre = guard.preflight({ method, url, header });
      if (pre && pre.kind === 'respond') return send(res, pre.status, pre.headers, pre.body);
      const rid = { [REQUEST_ID_HEADER]: requestIdFrom(header(REQUEST_ID_HEADER)) };
      const tooLarge = () => {
        res.on('finish', () => req.destroy());
        return send(res, 413, { ...rid, connection: 'close' }, { error: 'payload_too_large', max_bytes: max });
      };

      let raw: Buffer;
      if (Buffer.isBuffer(req.rawBody)) raw = req.rawBody;
      else if (req._body || req.readableEnded) {
        if (Buffer.isBuffer(req.body)) raw = req.body;
        else return next(new Error('pentos: body already parsed; mount pentosExpress before body parsers'));
      } else {
        const declared = Number(req.headers['content-length'] ?? NaN);
        if (Number.isFinite(declared) && declared > max) return tooLarge();
        const r = await readRaw(req, max);
        if (!r) return tooLarge();
        raw = r;
      }
      if (raw.length > max) return tooLarge();
      if ((method === 'GET' || method === 'HEAD') && raw.length) {
        return send(res, 400, rid, { error: 'body_not_allowed', detail: `${method} must not carry a body` });
      }
      req.rawBody = raw;

      const out = await guard.handle({ method, url, header, body: raw });
      if (out.kind === 'respond') return send(res, out.status, out.headers, out.body);

      for (const [k, v] of Object.entries(out.headers)) res.setHeader(k, v);
      req.pentos = out.ctx;
      const ctx = out.ctx;
      res.once('finish', () => void guard.settle(ctx, res.statusCode));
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
