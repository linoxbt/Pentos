import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AddressInfo } from 'node:net';
import { request, type Server } from 'node:http';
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

/** A raw HTTP/1.1 request, so tests control Content-Length, chunking and timing. */
function raw(
  base: string,
  o: { method: string; path: string; headers?: Record<string, string>; chunks?: Buffer[]; declaredLength?: number; holdBody?: boolean },
): Promise<{ status: number; body: string; headers: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const u = new URL(base);
    const headers: Record<string, string | number> = { ...(o.headers ?? {}) };
    if (o.declaredLength !== undefined) headers['content-length'] = o.declaredLength;
    const req = request({ host: u.hostname, port: u.port, method: o.method, path: o.path, headers }, (res) => {
      const parts: Buffer[] = [];
      res.on('data', (c: Buffer) => parts.push(c));
      res.on('end', () => {
        resolve({ status: res.statusCode!, body: Buffer.concat(parts).toString('utf8'), headers: res.headers });
        req.destroy(); // never leave a half-sent request open (server close would wait for it)
      });
      res.on('error', reject);
    });
    req.on('error', () => {}); // the server may close while we are still writing
    if (o.holdBody) {
      req.flushHeaders(); // headers only; the body never comes
      return;
    }
    for (const c of o.chunks ?? []) req.write(c);
    req.end();
  });
}

function limitedApps(kind: 'express' | 'fastify') {
  const g = makeGuard();
  const max = 1000;
  let base = '';
  let stop: () => Promise<void> = async () => {};
  let fail = false;
  const start = async () => {
    if (kind === 'express') {
      const app = express();
      app.use(pentosExpress(g.guard, { maxBodyBytes: max }) as express.RequestHandler);
      app.post('/tickets', (req, res) => {
        res.status(fail ? 500 : 201).json({ ok: !fail });
      });
      app.get('/events', (_req, res) => {
        res.json({ ok: true });
      });
      const server = app.listen(0);
      await new Promise((r) => server.once('listening', r));
      base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      stop = () => new Promise<void>((r) => server.close(() => r()));
    } else {
      const app = Fastify();
      await app.register(pentosFastify, { guard: g.guard, maxBodyBytes: max });
      // a parser that does not keep raw bytes: its bodies cannot be verified
      app.addContentTypeParser('application/x-custom', { parseAs: 'string' }, (_req, body, done) => done(null, { custom: body }));
      // what @fastify/multipart does: leave the stream for the handler, body stays undefined
      app.addContentTypeParser('multipart/form-data', (_req, _payload, done) => done(null));
      app.post('/tickets', async (_req, reply) => reply.code(fail ? 500 : 201).send({ ok: !fail }));
      app.get('/events', async () => ({ ok: true }));
      base = await app.listen({ port: 0, host: '127.0.0.1' });
      stop = () => app.close();
    }
  };
  return { g, max, start, stop: () => stop(), base: () => base, setFail: (v: boolean) => (fail = v) };
}

describe.each(['express', 'fastify'] as const)('%s adapter: limits and canonical edge cases', (kind) => {
  const t = limitedApps(kind);
  beforeAll(() => t.start());
  afterAll(() => t.stop());
  const signed = (a: PentosAgent, method: string, path: string, body?: string) =>
    a.signRequest({ serviceId: POLICY.service_id, method, url: `${t.base()}${path}`, body });

  it('missing headers are refused before the body is read', async () => {
    const r = await raw(t.base(), { method: 'POST', path: '/tickets', declaredLength: 50_000_000, holdBody: true });
    expect(r.status).toBe(401);
    expect(JSON.parse(r.body)).toMatchObject({ error: 'missing_headers' });
    expect(r.headers['x-request-id']).toEqual(expect.any(String));
  });

  it('413 for a declared or streamed body over maxBodyBytes', async () => {
    const a = t.g.mk();
    const big = 'x'.repeat(t.max + 1);
    const r1 = await raw(t.base(), {
      method: 'POST',
      path: '/tickets',
      headers: { ...signed(a, 'POST', '/tickets', big), 'content-type': 'text/plain' },
      chunks: [Buffer.from(big)],
      declaredLength: big.length,
    });
    expect(r1.status).toBe(413);
    // chunked, no Content-Length
    const r2 = await raw(t.base(), {
      method: 'POST',
      path: '/tickets',
      headers: { ...signed(a, 'POST', '/tickets', 'y'), 'content-type': 'text/plain' },
      chunks: Array.from({ length: 5 }, () => Buffer.alloc(400, 'y')),
    });
    expect(r2.status).toBe(413);
  });

  it('GET with a body is refused (the SDK never sends one)', async () => {
    const a = t.g.mk();
    const r = await raw(t.base(), {
      method: 'GET',
      path: '/events',
      headers: { ...signed(a, 'GET', '/events', 'sneaky'), 'content-type': 'text/plain' },
      chunks: [Buffer.from('sneaky')],
      declaredLength: 6,
    });
    expect(r.status).toBe(400);
    expect(JSON.parse(r.body)).toMatchObject({ error: 'body_not_allowed' });
  });

  it('a bare trailing "?" verifies (SDK signs "/tickets", the server sees "/tickets?")', async () => {
    const a = t.g.mk();
    const res = await a.fetch(`${t.base()}/tickets?`, { method: 'POST', body: '{}', headers: { 'content-type': 'application/json' } });
    expect(res.status).toBe(201);
  });

  it('a 5xx from the route refunds the unit', async () => {
    const a = t.g.mk();
    t.setFail(true);
    const r = await a.fetch(`${t.base()}/tickets`, { method: 'POST', body: '{}', headers: { 'content-type': 'application/json' } });
    expect(r.status).toBe(500);
    t.setFail(false);
    await new Promise((r) => setTimeout(r, 20)); // settle runs on 'finish' / onResponse
    expect((await t.g.guard.humanUsage(view('x').did_hash)).used).toBe(1); // only the earlier '?' purchase
  });

  it.runIf(kind === 'fastify')('415 when another parser consumed the body without keeping raw bytes', async () => {
    const a = t.g.mk();
    const r = await raw(t.base(), {
      method: 'POST',
      path: '/tickets',
      headers: { ...signed(a, 'POST', '/tickets', 'abc'), 'content-type': 'application/x-custom' },
      chunks: [Buffer.from('abc')],
      declaredLength: 3,
    });
    expect(r.status).toBe(415);
    expect(JSON.parse(r.body)).toMatchObject({ error: 'unsupported_body' });
  });

  it.runIf(kind === 'fastify')('415 for a streamed body (multipart) signed as if it were empty', async () => {
    const a = t.g.mk();
    const before = (await t.g.guard.humanUsage(view('x').did_hash)).used;
    const r = await raw(t.base(), {
      method: 'POST',
      path: '/tickets',
      headers: { ...signed(a, 'POST', '/tickets', ''), 'content-type': 'multipart/form-data; boundary=x' },
      chunks: [Buffer.from('--x\r\nContent-Disposition: form-data; name="f"\r\n\r\nunsigned\r\n--x--\r\n')],
      declaredLength: 66,
    });
    expect(r.status).toBe(415);
    expect(JSON.parse(r.body)).toMatchObject({ error: 'unsupported_body' });
    expect((await t.g.guard.humanUsage(view('x').did_hash)).used).toBe(before);
  });
});
