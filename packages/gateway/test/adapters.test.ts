import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import express from 'express';
import Fastify, { type FastifyInstance } from 'fastify';
import { PentosAgent, PentosError } from '@pentos/agent';
import { PENTOS_HEADERS } from '@pentos/shared';
import { MemoryStore, pentosGuard, RegistryCache, policyHash, type PentosGuard } from '../src/index';
import { pentosExpress } from '../src/adapters/express';
import { pentosFastify } from '../src/adapters/fastify';
import { FakeChain, POLICY, view } from './helpers';

function makeGuard(): { guard: PentosGuard; chain: FakeChain; mk: () => PentosAgent } {
  const chain = new FakeChain();
  const guard = pentosGuard({
    policy: { ...POLICY, per_human: { window: '1d', units: 3 }, min_reputation: 0 },
    redis: new MemoryStore(),
    registry: new RegistryCache(chain),
    unsafeSkipBootCheck: true,
    gatewayPubkey: '02' + 'ee'.repeat(32),
  });
  const mk = () => {
    const { agent } = PentosAgent.generate();
    chain.agents.set(agent.pubkeyHex, view(agent.pubkeyHex));
    return agent;
  };
  return { guard, chain, mk };
}

async function contract(base: string, mk: () => PentosAgent) {
  const a = mk();
  // discovery
  const d = await a.discover(base);
  expect(d.service_id).toBe(POLICY.service_id);
  expect(d.policy_hash).toBe(policyHash({ ...POLICY, per_human: { window: '1d', units: 3 }, min_reputation: 0 }));
  // JSON body: hashed raw, parsed for the handler
  const body = JSON.stringify({ qty: 2, note: 'héllo  spaced' });
  const res = await a.fetch(`${base}/tickets?src=test`, { method: 'POST', body, headers: { 'content-type': 'application/json' } });
  expect(res.status).toBe(201);
  const json = await res.json();
  expect(json).toMatchObject({ parsed: { qty: 2, note: 'héllo  spaced' }, raw: body, did: view('x').did_hash, remaining: 2 });
  expect(res.headers.get(PENTOS_HEADERS.remaining)).toBe('2');
  // GET without body, :param route
  expect((await a.fetch(`${base}/events/7`)).status).toBe(200);
  // quota probe
  expect((await a.quota(base)).remaining).toBe(2);
  // error JSON reaches the client as PentosError
  const err = await a.fetch(`${base}/nowhere`).catch((e: unknown) => e);
  expect(err).toBeInstanceOf(PentosError);
  expect(err).toMatchObject({ status: 404, code: 'route_not_in_policy' });
  // unsigned request
  const plain = await fetch(`${base}/tickets`, { method: 'POST', body: '{}', headers: { 'content-type': 'application/json' } });
  expect(plain.status).toBe(401);
  expect(await plain.json()).toMatchObject({ error: 'missing_headers' });
  // exhaust the shared quota with a second agent of the same human
  const b = mk();
  await b.fetch(`${base}/tickets`, { method: 'POST', body: '{"qty":1}', headers: { 'content-type': 'application/json' } });
  await b.fetch(`${base}/tickets`, { method: 'POST', body: '{"qty":1}', headers: { 'content-type': 'application/json' } });
  const e2 = await a
    .fetch(`${base}/tickets`, { method: 'POST', body: '{"qty":1}', headers: { 'content-type': 'application/json' } })
    .catch((e: unknown) => e);
  expect(e2).toMatchObject({ status: 429, code: 'human_quota_exhausted', remaining: 0 });
  // probe on exhausted quota still answers
  expect((await b.quota(base)).remaining).toBe(0);
}

describe('express adapter', () => {
  let server: Server;
  let base: string;
  const g = makeGuard();
  beforeAll(async () => {
    const app = express();
    app.use(pentosExpress(g.guard) as express.RequestHandler);
    app.use(express.json()); // must be a no-op after the guard
    app.post('/tickets', (req, res) => {
      const r = req as typeof req & { pentos: { didHash: string; remaining: number }; rawBody: Buffer };
      res.status(201).json({ parsed: req.body, raw: r.rawBody.toString('utf8'), did: r.pentos.didHash, remaining: r.pentos.remaining });
    });
    app.get('/events/:id', (_req, res) => {
      res.json({ ok: true });
    });
    server = app.listen(0);
    await new Promise((r) => server.once('listening', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise<void>((r) => server.close(() => r())));

  it('discovery, signed JSON body, quota probe, error JSON and shared quota', () => contract(base, g.mk));
});

describe('fastify adapter', () => {
  let app: FastifyInstance;
  let base: string;
  const g = makeGuard();
  beforeAll(async () => {
    app = Fastify();
    await app.register(pentosFastify, { guard: g.guard });
    app.post('/tickets', async (req, reply) =>
      reply.code(201).send({ parsed: req.body, raw: req.rawBody?.toString('utf8'), did: req.pentos!.didHash, remaining: req.pentos!.remaining }),
    );
    app.get('/events/:id', async () => ({ ok: true }));
    base = await app.listen({ port: 0, host: '127.0.0.1' });
  });
  afterAll(() => app.close());

  it('discovery, signed JSON body, quota probe, error JSON and shared quota', () => contract(base, g.mk));
});

describe('public reads for the console', () => {
  it('serves per-human usage and discovery with CORS, without a signature', async () => {
    const { guard, chain } = makeGuard();
    const { withPentos } = await import('../src/adapters/next');
    const h = withPentos(async () => Response.json({ ok: true }, { status: 201 }), guard);
    const f = (async (input: URL | string | Request, init?: RequestInit) => h(new Request(input, init), undefined)) as typeof fetch;
    const agent = PentosAgent.fromKey('33'.repeat(32), { fetch: f });
    chain.agents.set(agent.pubkeyHex, view(agent.pubkeyHex));
    const did = view('x').did_hash;
    const usage = async () => {
      const r = await h(new Request(`https://svc.test/pentos/v1/human/${did}`), undefined);
      expect(r.headers.get('access-control-allow-origin')).toBe('*');
      return r.json();
    };
    expect(await usage()).toMatchObject({ used: 0, quota: 3, remaining: 3, window: '1d', service_id: POLICY.service_id });
    expect((await agent.fetch('https://svc.test/tickets', { method: 'POST', body: '{}' })).status).toBe(201);
    const u = await usage();
    expect(u).toMatchObject({ used: 1, remaining: 2 });
    expect(u.resets_at % 86400).toBe(0);
    const disc = await h(new Request('https://svc.test/.well-known/pentos.json'), undefined);
    expect(disc.headers.get('access-control-allow-origin')).toBe('*');
    // not a did_hash: falls through to the signed pipeline and is refused
    expect((await h(new Request(`https://svc.test/pentos/v1/human/${'z'.repeat(64)}`), undefined)).status).toBe(401);
  });
});
