import cors from '@fastify/cors';
import rateLimit from '@fastify/rate-limit';
import Fastify, { type FastifyInstance, type FastifyServerOptions } from 'fastify';
import { createAttestation, isValidAddress } from './attest';
import type { AttestorConfig } from './config';
import { lookupMeId, MeIdLookupError, MeIdUnexpectedResponse, type MeIdDecision, type MeIdSource } from './meid';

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
    // Blanket trust let any client pick its IP via X-Forwarded-For and dodge the
    // per-IP limit (audit S7). Trust exactly the configured number of proxy hops.
    trustProxy: config.trustProxy > 0 ? (_addr: string, hop: number) => hop < config.trustProxy : false,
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
      // Keyed by (client IP, address): keyed by the address alone, anyone could burn
      // a victim's 3/min and lock them out of binding (audit S7).
      const limit = addressLimiter.take(`${req.ip}|${address}`, now());
      if (!limit.ok) {
        reply.header('retry-after', String(limit.retryAfterSecs));
        return reply.code(429).send({ reason: 'rate_limited', retry_after: limit.retryAfterSecs });
      }

      let decision: MeIdDecision;
      try {
        decision = await lookupMeId(meid, address, { subAccounts: config.subAccountLookup, policy: config.policy });
      } catch (err) {
        const status = err instanceof MeIdLookupError ? err.status : undefined;
        if (err instanceof MeIdUnexpectedResponse) {
          req.log.error({ address, err: err.message }, 'meid_unexpected_response');
          return reply.code(502).send({ reason: 'meid_unexpected_response', checked_address: address });
        }
        req.log.warn({ address, upstream_status: status, err: (err as Error).message }, 'me_id_lookup_failed');
        return reply.code(502).send({ reason: 'me_id_lookup_failed' });
      }
      if (!decision.ok) {
        const log = decision.status === 502 ? req.log.error.bind(req.log) : req.log.info.bind(req.log);
        log({ address, ...decision.extra }, decision.reason);
        return reply.code(decision.status).send({ reason: decision.reason, checked_address: address, ...decision.extra });
      }

      const att = createAttestation({
        address,
        did: decision.did,
        chainId: config.chainId,
        contract: config.contract,
        privateKeyHex: config.privateKeyHex,
        pubkeyHex: config.pubkeyHex,
        ttlSecs: config.ttlSecs,
        now: Math.floor(now() / 1000),
      });
      // Never log the raw DID: address, did_hash and expiry only (spec 9).
      req.log.info({ address, did_hash: att.did_hash, expiry: att.expiry, via: decision.via }, 'attested');
      return reply.send({ ...att, did_source: meid.kind, me_id_via: decision.via });
    },
  );

  return app;
}
