import Fastify, { type FastifyBaseLogger } from 'fastify';
import cors from '@fastify/cors';
import rateLimit from '@fastify/rate-limit';
import { Relayer, RelayError, type PayIntent } from './relay';

export interface ServerOptions {
  relayer: Relayer;
  corsOrigins?: string[] | true;
  perIpPerMin?: number;
  /** reverse-proxy hops to trust for the client IP; 0 (default) ignores X-Forwarded-For */
  trustProxy?: number;
  logger?: boolean | FastifyBaseLogger | object;
}

const payBody = {
  type: 'object',
  required: ['agent_pubkey', 'to', 'amount', 'nonce', 'expiry', 'sig'],
  additionalProperties: false,
  properties: {
    agent_pubkey: { type: 'string', maxLength: 66 },
    to: { type: 'string', maxLength: 128 },
    amount: { type: 'string', maxLength: 40 },
    nonce: { type: 'integer', minimum: 1 },
    expiry: { type: 'integer', minimum: 0 },
    sig: { type: 'string', maxLength: 128 },
  },
} as const;

/** Spec 10: POST /v1/pay and GET /v1/status. The relayer is permissionless and untrusted. */
export async function buildServer(o: ServerOptions) {
  // Behind a proxy without trustProxy every request carries the proxy's IP, so the
  // per-IP limit turns global; trusting every hop makes X-Forwarded-For spoofable.
  // Trust exactly the configured number of hops (default none).
  const hops = o.trustProxy ?? 0;
  const app = Fastify({ logger: o.logger ?? true, bodyLimit: 4096, trustProxy: hops > 0 ? (_addr: string, hop: number) => hop < hops : false });
  o.relayer.attachLogger(app.log);
  await app.register(cors, { origin: o.corsOrigins ?? true });
  await app.register(rateLimit, {
    global: true,
    max: o.perIpPerMin ?? 600,
    timeWindow: '1 minute',
    errorResponseBuilder: () => ({ statusCode: 429, reason: 'rate_limited' }),
  });

  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof RelayError) {
      const retry = err.extra.retry_after;
      if (err.status === 429 && typeof retry === 'number') reply.header('retry-after', String(retry));
      return reply.code(err.status).send(err.body());
    }
    const e = err as { validation?: Array<{ instancePath?: string; params?: { missingProperty?: string } }>; statusCode?: number };
    if (e.validation) {
      const v = e.validation[0];
      const field = v?.params?.missingProperty ?? v?.instancePath?.replace(/^\//, '') ?? 'body';
      return reply.code(400).send({ reason: 'invalid_intent', field });
    }
    if (e.statusCode === 429) return reply.code(429).send({ reason: 'rate_limited' });
    if (e.statusCode && e.statusCode < 500) return reply.code(e.statusCode).send({ reason: 'bad_request' });
    app.log.error({ err: (err as Error).message }, 'unhandled');
    return reply.code(500).send({ reason: 'internal' });
  });

  app.post('/v1/pay', { schema: { body: payBody } }, async (req) => o.relayer.pay(req.body as PayIntent));

  app.get('/v1/status', async (_req, reply) => {
    try {
      return await o.relayer.status();
    } catch (e) {
      return reply.code(502).send({ reason: 'chain_unavailable', detail: (e as Error).message.slice(0, 200) });
    }
  });

  app.get('/healthz', async () => ({ ok: true }));
  return app;
}
