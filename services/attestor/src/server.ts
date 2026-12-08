import cors from '@fastify/cors';
import rateLimit from '@fastify/rate-limit';
import Fastify, { type FastifyInstance, type FastifyServerOptions } from 'fastify';
import { createAttestation, isValidAddress } from './attest';
import type { AttestorConfig } from './config';
import { MeIdLookupError, type MeIdSource } from './meid';

export interface AttestorDeps {
  config: AttestorConfig;
  meid: MeIdSource;
  logger?: FastifyServerOptions['logger'];
  now?: () => number;
}

/** Fixed-window limiter keyed by address (the IP limit comes from @fastify/rate-limit). */
class AddressLimiter {
  private hits = new Map<string, { count: number; windowStart: number }>();
  constructor(private readonly max: number, private readonly windowMs = 60_000) {}

  take(key: string, nowMs: number): { ok: boolean; retryAfterSecs: number } {
    const cur = this.hits.get(key);
    if (!cur || nowMs - cur.windowStart >= this.windowMs) {
      this.hits.set(key, { count: 1, windowStart: nowMs });
      if (this.hits.size > 10_000) this.prune(nowMs);
      return { ok: true, retryAfterSecs: 0 };
    }
    cur.count += 1;
    const retryAfterSecs = Math.ceil((cur.windowStart + this.windowMs - nowMs) / 1000);
    return { ok: cur.count <= this.max, retryAfterSecs };
  }

  private prune(nowMs: number) {
    for (const [k, v] of this.hits) if (nowMs - v.windowStart >= this.windowMs) this.hits.delete(k);
  }
}

export async function buildServer(deps: AttestorDeps): Promise<FastifyInstance> {
  const { config, meid } = deps;
  const now = deps.now ?? (() => Date.now());
  const app = Fastify({
    logger: deps.logger ?? { level: process.env.LOG_LEVEL ?? 'info' },
    trustProxy: true,
    genReqId: () => crypto.randomUUID(),
  });

  await app.register(cors, { origin: config.corsOrigins, methods: ['GET', 'POST'] });
  await app.register(rateLimit, {
    global: false,
    errorResponseBuilder: (_req, ctx) => ({ statusCode: 429, reason: 'rate_limited', retry_after: Math.ceil(ctx.ttl / 1000) }),
  });
  const addressLimiter = new AddressLimiter(config.rateLimit.perAddressPerMin);

  app.get('/healthz', async () => ({
    ok: true,
    chain_id: config.chainId,
    contract: config.contract,
    did_source: meid.kind,
  }));

  app.get('/v1/pubkey', async () => ({
    attestor_pubkey: config.pubkeyHex,
    attestor_pubkey_base64: Buffer.from(config.pubkeyHex, 'hex').toString('base64'),
  }));

  app.post<{ Body: { address?: unknown } }>(
    '/v1/attest',
    {
      config: { rateLimit: { max: config.rateLimit.perIpPerMin, timeWindow: '1 minute' } },
      schema: {
        body: {
          type: 'object',
          required: ['address'],
          properties: { address: { type: 'string', maxLength: 128 } },
        },
      },
    },
    async (req, reply) => {
      const address = String(req.body.address);
      if (!isValidAddress(address, config.prefix)) {
        return reply.code(400).send({ reason: 'invalid_address', checked_address: address });
      }
      const limit = addressLimiter.take(address, now());
      if (!limit.ok) {
        reply.header('retry-after', String(limit.retryAfterSecs));
        return reply.code(429).send({ reason: 'rate_limited', retry_after: limit.retryAfterSecs });
      }

      let result;
      try {
        result = await meid.getMeIdByAddress(address);
      } catch (err) {
        const status = err instanceof MeIdLookupError ? err.status : undefined;
        req.log.warn({ address, upstream_status: status, err: (err as Error).message }, 'me_id_lookup_failed');
        return reply.code(502).send({ reason: 'me_id_lookup_failed' });
      }
      if (!result.hasMeId) {
        req.log.info({ address }, 'no_me_id');
        return reply.code(404).send({ reason: 'no_me_id', checked_address: address });
      }

      const att = createAttestation({
        address,
        did: result.info.did,
        chainId: config.chainId,
        contract: config.contract,
        privateKeyHex: config.privateKeyHex,
        pubkeyHex: config.pubkeyHex,
        ttlSecs: config.ttlSecs,
        now: Math.floor(now() / 1000),
      });
      // Never log the raw DID: address, did_hash and expiry only (spec 9).
      req.log.info({ address, did_hash: att.did_hash, expiry: att.expiry }, 'attested');
      return reply.send({ ...att, did_source: meid.kind });
    },
  );

  return app;
}
