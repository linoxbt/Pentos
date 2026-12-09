import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  DISCOVERY_PATH,
  PUBLIC_HEADERS,
  QUOTA_PROBE_PATH,
  REQUEST_ID_HEADER,
  isPublicPath,
  type PentosContext,
  type PentosGuard,
} from '../guard';
import { requestIdFrom } from '../log';

declare module 'fastify' {
  interface FastifyRequest {
    pentos?: PentosContext;
    rawBody?: Buffer;
  }
}

export interface PentosFastifyOptions {
  guard: PentosGuard;
  /** body cap (fastify bodyLimit for the parsers below), default guard.maxBodyBytes (1 MiB): 413 above it */
  maxBodyBytes?: number;
}

const headerOf = (req: FastifyRequest) => (n: string) => {
  const v = req.headers[n.toLowerCase()];
  return Array.isArray(v) ? v[0] : v;
};

/**
 * Fastify plugin. Replaces the JSON and catch-all body parsers with ones that
 * keep the raw bytes (req.rawBody), so the signature covers exactly what was
 * sent, then runs the guard in preHandler. The Pentos headers and timestamp are
 * checked in onRequest, before any body is read, and bodies are capped at
 * maxBodyBytes. A body handled by some other content-type parser (no rawBody,
 * e.g. @fastify/multipart streaming it later) is refused with 415: its bytes
 * cannot be hashed. GET and HEAD must not carry
 * a body (400). Serves /.well-known/pentos.json and the HEAD quota probe. A 5xx
 * response refunds the request's quota. Registered without encapsulation so it
 * covers every route.
 */
async function plugin(app: FastifyInstance, opts: PentosFastifyOptions) {
  const { guard } = opts;
  const bodyLimit = opts.maxBodyBytes ?? guard.maxBodyBytes;
  app.removeContentTypeParser(['application/json', 'text/plain']);
  app.addContentTypeParser('application/json', { parseAs: 'buffer', bodyLimit }, (req, body, done) => {
    const buf = body as Buffer;
    (req as FastifyRequest).rawBody = buf;
    if (buf.length === 0) return done(null, undefined);
    try {
      done(null, JSON.parse(buf.toString('utf8')));
    } catch (e) {
      (e as { statusCode?: number }).statusCode = 400;
      done(e as Error, undefined);
    }
  });
  app.addContentTypeParser('*', { parseAs: 'buffer', bodyLimit }, (req, body, done) => {
    (req as FastifyRequest).rawBody = body as Buffer;
    done(null, body);
  });

  const pub = async (req: FastifyRequest, reply: FastifyReply) => {
    const r = await guard.publicRoute('GET', req.url);
    return reply
      .code(r?.status ?? 404)
      .headers(r?.headers ?? PUBLIC_HEADERS)
      .send(r?.body ?? { error: 'not_found' });
  };
  app.get(DISCOVERY_PATH, pub);
  app.get('/pentos/v1/proof/:epoch/:did', pub);
  app.get('/pentos/v1/human/:did', pub);
  app.head(QUOTA_PROBE_PATH, async (_req, reply) => reply.code(204).send());

  const isPublic = (req: FastifyRequest) => req.method === 'GET' && isPublicPath(req.url.split('?')[0]!);

  // before the body is read
  app.addHook('onRequest', async (req: FastifyRequest, reply: FastifyReply) => {
    if (isPublic(req)) return;
    const pre = guard.preflight({ method: req.method, url: req.url, header: headerOf(req) });
    if (pre && pre.kind === 'respond') {
      reply.headers(pre.headers).code(pre.status);
      return pre.body ? reply.send(pre.body) : reply.send();
    }
    const len = Number(req.headers['content-length'] ?? 0);
    if ((req.method === 'GET' || req.method === 'HEAD') && (len > 0 || req.headers['transfer-encoding'])) {
      return reply
        .code(400)
        .headers({ [REQUEST_ID_HEADER]: requestIdFrom(headerOf(req)(REQUEST_ID_HEADER)) })
        .send({ error: 'body_not_allowed', detail: `${req.method} must not carry a body` });
    }
  });

  app.addHook('preHandler', async (req: FastifyRequest, reply: FastifyReply) => {
    if (isPublic(req)) return;
    // A body handled by any other parser has no rawBody: either parsed already
    // (req.body set) or left as a stream for later (multipart). Neither can be
    // hashed, so a request that carries a body must have come through ours.
    const carriesBody = Number(req.headers['content-length'] ?? 0) > 0 || req.headers['transfer-encoding'] !== undefined;
    const parsedElsewhere = req.rawBody === undefined && (carriesBody || (req.body !== undefined && req.body !== null));
    if (parsedElsewhere) {
      return reply
        .code(415)
        .headers({ [REQUEST_ID_HEADER]: requestIdFrom(headerOf(req)(REQUEST_ID_HEADER)) })
        .send({ error: 'unsupported_body', detail: 'body was parsed by a parser that does not keep the raw bytes; it cannot be verified' });
    }
    const out = await guard.handle({ method: req.method, url: req.url, header: headerOf(req), body: req.rawBody ?? null });
    reply.headers(out.headers);
    if (out.kind === 'respond') {
      reply.code(out.status);
      return out.body ? reply.send(out.body) : reply.send();
    }
    req.pentos = out.ctx;
  });

  app.addHook('onResponse', async (req: FastifyRequest, reply: FastifyReply) => {
    if (req.pentos) await guard.settle(req.pentos, reply.statusCode);
  });
}
(plugin as unknown as Record<symbol, boolean>)[Symbol.for('skip-override')] = true;
(plugin as unknown as Record<symbol, string>)[Symbol.for('fastify.display-name')] = 'pentos';

export const pentosFastify = plugin;
