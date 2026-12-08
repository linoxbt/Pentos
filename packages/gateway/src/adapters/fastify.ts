import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { DISCOVERY_PATH, PUBLIC_HEADERS, QUOTA_PROBE_PATH, isPublicPath, type PentosContext, type PentosGuard } from '../guard';

declare module 'fastify' {
  interface FastifyRequest {
    pentos?: PentosContext;
    rawBody?: Buffer;
  }
}

export interface PentosFastifyOptions {
  guard: PentosGuard;
}

/**
 * Fastify plugin. Replaces the JSON and catch-all body parsers with ones that
 * keep the raw bytes (req.rawBody), so the signature covers exactly what was
 * sent, then runs the guard in preHandler. Serves /.well-known/pentos.json and
 * the HEAD quota probe. Registered without encapsulation so it covers every route.
 */
async function plugin(app: FastifyInstance, opts: PentosFastifyOptions) {
  const { guard } = opts;
  app.removeContentTypeParser(['application/json', 'text/plain']);
  app.addContentTypeParser('application/json', { parseAs: 'buffer' }, (req, body, done) => {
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
  app.addContentTypeParser('*', { parseAs: 'buffer' }, (req, body, done) => {
    (req as FastifyRequest).rawBody = body as Buffer;
    done(null, body);
  });

  const pub = async (req: FastifyRequest, reply: FastifyReply) => {
    const r = await guard.publicRoute('GET', req.url);
    return reply.code(r?.status ?? 404).headers(PUBLIC_HEADERS).send(r?.body ?? { error: 'not_found' });
  };
  app.get(DISCOVERY_PATH, pub);
  app.get('/pentos/v1/proof/:epoch/:did', pub);
  app.get('/pentos/v1/human/:did', pub);
  app.head(QUOTA_PROBE_PATH, async (_req, reply) => reply.code(204).send());

  app.addHook('preHandler', async (req: FastifyRequest, reply: FastifyReply) => {
    if (req.method === 'GET' && isPublicPath(req.url.split('?')[0]!)) return;
    const out = await guard.handle({
      method: req.method,
      url: req.url,
      header: (n) => {
        const v = req.headers[n.toLowerCase()];
        return Array.isArray(v) ? v[0] : v;
      },
      body: req.rawBody ?? null,
    });
    reply.headers(out.headers);
    if (out.kind === 'respond') {
      reply.code(out.status);
      return out.body ? reply.send(out.body) : reply.send();
    }
    req.pentos = out.ctx;
  });
}
(plugin as unknown as Record<symbol, boolean>)[Symbol.for('skip-override')] = true;
(plugin as unknown as Record<symbol, string>)[Symbol.for('fastify.display-name')] = 'pentos';

export const pentosFastify = plugin;
