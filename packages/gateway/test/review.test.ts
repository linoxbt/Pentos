/**
 * Regression tests for the independent review's gateway findings:
 * - agents of a detached principal are refused even when require_bound is off
 * - a flood of never-seen keys cannot starve lookups of known agents
 * - policy routes match the way Express and Fastify route (case, percent-escapes)
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import net, { type AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { randomBytes } from 'node:crypto';
import express from 'express';
import Fastify, { type FastifyInstance } from 'fastify';
import { PentosAgent } from '@pentos/agent';
import { bodyHashHex, generateKey, PENTOS_HEADERS, requestPayload, signPayload, type Policy } from '@pentos/shared';
import { applyEvents, MemoryStore, pentosGuard, RegistryCache, withPentos } from '../src/index';
import { isCanonicalPath } from '../src/guard';
import { pentosExpress } from '../src/adapters/express';
import { pentosFastify } from '../src/adapters/fastify';
import { FakeChain, POLICY, view } from './helpers';

const BASE = 'http://svc.test';
const code = (p: Promise<unknown>) =>
  p.then(
    (r) => (r as Response).status,
    (e: { code?: string }) => e.code ?? String(e),
  );

describe('detached principal under require_bound=false', () => {
  function setup() {
    const chain = new FakeChain();
    const t = 1_764_245_000_000;
    const now = () => t;
    const guard = pentosGuard({
      policy: { ...POLICY, require_bound: false, min_reputation: 0 },
      redis: new MemoryStore(now),
      registry: new RegistryCache(chain, { now }),
      now,
      unsafeSkipBootCheck: true,
      logger: false,
    });
    const handler = withPentos(async () => Response.json({ ok: true }), guard);
    const fetchImpl = (async (i: RequestInfo | URL, init?: RequestInit) => handler(new Request(i, init), {})) as typeof fetch;
    const { agent } = PentosAgent.generate({ fetch: fetchImpl, now, verifyService: false });
    return { chain, agent, t, guard };
  }
  const buy = (a: PentosAgent) => a.fetch(`${BASE}/tickets`, { method: 'POST', body: '{"qty":1}', headers: { 'content-type': 'application/json' }, serviceId: POLICY.service_id });

  it('refuses an agent whose epoch moved, even if the view says only "unbound"', async () => {
    const s = setup();
    s.chain.agents.set(s.agent.pubkeyHex, view(s.agent.pubkeyHex, { valid: false, reason: 'unbound', did_hash: '', epoch: 0, principal_epoch: 1 }));
    expect(await code(buy(s.agent))).toBe('epoch');
    expect(await s.guard.usage(s.guard.currentEpoch())).toEqual({});
  });

  it('refuses an agent with no DID, and one past its expiry', async () => {
    const s = setup();
    s.chain.agents.set(s.agent.pubkeyHex, view(s.agent.pubkeyHex, { valid: false, reason: 'unbound', did_hash: '' }));
    expect(await code(buy(s.agent))).toBe('epoch');
    const s2 = setup();
    s2.chain.agents.set(s2.agent.pubkeyHex, view(s2.agent.pubkeyHex, { valid: false, reason: 'unbound', expiry: Math.floor(s2.t / 1000) - 60 }));
    expect(await code(buy(s2.agent))).toBe('expired');
  });

  it('still serves a lapsed attestation (the soft "unbound") when require_bound is off', async () => {
    const s = setup();
    s.chain.agents.set(s.agent.pubkeyHex, view(s.agent.pubkeyHex, { valid: false, reason: 'unbound' }));
    expect(await code(buy(s.agent))).toBe(200);
  });
});

/** A chain node that answers each query in `latency` ms. */
class SlowChain extends FakeChain {
  queries = 0;
  constructor(private readonly latency: number) {
    super();
  }
  override async agent(pk: string) {
    this.queries++;
    await new Promise((r) => setTimeout(r, this.latency));
    return super.agent(pk);
  }
}

describe('flood of never-seen keys', () => {
  it('a known agent whose cache entry expired is still served', async () => {
    const chain = new SlowChain(100);
    const registry = new RegistryCache(chain, { ttlMs: 1, staleGraceMs: 0 });
    const guard = pentosGuard({ policy: { ...POLICY, min_reputation: 0 }, redis: new MemoryStore(), registry, unsafeSkipBootCheck: true, logger: false, registryBudgetMs: 2000 });
    const handler = withPentos(async () => Response.json({ ok: true }), guard);
    const fetchImpl = (async (i: RequestInfo | URL, init?: RequestInit) => handler(new Request(i, init), {})) as typeof fetch;
    const { agent: good } = PentosAgent.generate({ fetch: fetchImpl, verifyService: false });
    chain.agents.set(good.pubkeyHex, view(good.pubkeyHex));
    const events = (a: PentosAgent) => code(a.fetch(`${BASE}/events`, { serviceId: POLICY.service_id }));
    expect(await events(good)).toBe(200); // seen once: a known key from now on
    await new Promise((r) => setTimeout(r, 5)); // its 1 ms cache entry has expired

    const attackers = Array.from({ length: 2000 }, () => PentosAgent.generate({ fetch: fetchImpl, verifyService: false }).agent);
    const flood = Promise.all(attackers.map(events));
    await new Promise((r) => setTimeout(r, 50));
    const t0 = Date.now();
    expect(await events(good)).toBe(200);
    expect(Date.now() - t0).toBeLessThan(1500);

    const tally = (await flood).reduce<Record<string, number>>((m, c) => ((m[c] = (m[c] ?? 0) + 1), m), {});
    // never-seen keys share a small lane: most are refused at once instead of queueing
    expect(tally.registry_unavailable).toBeGreaterThan(1500);
    expect(chain.queries).toBeLessThan(400);
  }, 60_000);

  it('an agent registered on-chain (register event seen) is served during a flood on its first request', async () => {
    const chain = new SlowChain(100);
    const registry = new RegistryCache(chain);
    const guard = pentosGuard({ policy: { ...POLICY, min_reputation: 0 }, redis: new MemoryStore(), registry, unsafeSkipBootCheck: true, logger: false, registryBudgetMs: 2000 });
    const handler = withPentos(async () => Response.json({ ok: true }), guard);
    const fetchImpl = (async (i: RequestInfo | URL, init?: RequestInit) => handler(new Request(i, init), {})) as typeof fetch;
    const events = (a: PentosAgent) => code(a.fetch(`${BASE}/events`, { serviceId: POLICY.service_id }));
    const fresh = Array.from({ length: 10 }, () => PentosAgent.generate({ fetch: fetchImpl, verifyService: false }).agent);
    const contract = 'me1pentos';
    for (const a of fresh) {
      chain.agents.set(a.pubkeyHex, view(a.pubkeyHex));
      applyEvents(registry, contract, [
        { type: 'wasm-agent_register', attributes: [{ key: '_contract_address', value: contract }, { key: 'agent', value: a.pubkeyHex }] },
      ]);
    }
    const attackers = Array.from({ length: 2000 }, () => PentosAgent.generate({ fetch: fetchImpl, verifyService: false }).agent);
    const flood = Promise.all(attackers.map(events));
    await new Promise((r) => setTimeout(r, 50));
    expect(await Promise.all(fresh.map(events))).toEqual(fresh.map(() => 200));
    await flood;
  }, 60_000);
});

describe('policy route matching vs framework routing', () => {
  const policy: Policy = {
    pentos: '1',
    service_id: 'routes-test',
    routes: { 'GET /events/:id': { scope: 'api:read', cost: 0 }, 'GET /events/vip': { scope: 'vip', cost: 5 } },
    per_human: { window: '1d', units: 100 },
    min_reputation: 0,
    require_bound: true,
  };
  function setup() {
    const chain = new FakeChain();
    const guard = pentosGuard({ policy, redis: new MemoryStore(), registry: new RegistryCache(chain), unsafeSkipBootCheck: true, logger: false });
    const { agent } = PentosAgent.generate({ verifyService: false });
    chain.agents.set(agent.pubkeyHex, view(agent.pubkeyHex, { scopes: ['api:read'] })); // no 'vip'
    return { guard, agent };
  }
  const get = (a: PentosAgent, url: string) => code(a.fetch(url, { serviceId: policy.service_id }));

  describe('express (case-insensitive routing)', () => {
    let server: Server;
    let base: string;
    const s = setup();
    beforeAll(async () => {
      const app = express();
      app.use(pentosExpress(s.guard) as express.RequestHandler);
      app.get('/events/vip', (_q, r) => r.json({ secret: 'vip-only' }));
      app.get('/events/:id', (_q, r) => r.json({ id: 'public' }));
      server = app.listen(0);
      await new Promise((r) => server.once('listening', r));
      base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });
    afterAll(() => new Promise<void>((r) => server.close(() => r())));

    it('/events/VIP is scoped as /events/vip', async () => {
      expect(await get(s.agent, `${base}/events/vip`)).toBe('scope_denied');
      expect(await get(s.agent, `${base}/events/VIP`)).toBe('scope_denied');
      expect(await get(s.agent, `${base}/events/42`)).toBe(200);
    });
  });

  describe('fastify (percent-decoding router)', () => {
    let app: FastifyInstance;
    let base: string;
    const s = setup();
    beforeAll(async () => {
      app = Fastify();
      await app.register(pentosFastify, { guard: s.guard });
      app.get('/events/vip', async () => ({ secret: 'vip-only' }));
      app.get('/events/:id', async () => ({ id: 'public' }));
      base = await app.listen({ port: 0, host: '127.0.0.1' });
    });
    afterAll(() => app.close());

    it('/events/%76ip is refused as non-canonical', async () => {
      expect(await get(s.agent, `${base}/events/%76ip`)).toBe('non_canonical_path');
      expect(await get(s.agent, `${base}/events/vip`)).toBe('scope_denied');
    });
  });

  it('isCanonicalPath', () => {
    for (const ok of ['/', '/events/vip', '/a/b-c_d.e~f', '/x/%20y', '/q/%E2%82%AC', "/a/b:c@d!$&'()*+,=", '/x/%23y'])
      expect(isCanonicalPath(ok), ok).toBe(true);
    for (const bad of ['events', 'http://x/events', '//x/events', '/a/../b', '/a/./b', '/a/%2e%2e/b', '/a%2Fb', '/a%5cb', '/a\\b', '/%76ip', '/%7E', '/%30',
      '/events/vip#x', '/events/vip;x', '/a b', '/caf\u00e9', '/a%zz', '/a%2', '/a"b', '/a<b>', '/a|b', '/a^b', '/a`b', '/a{b}'])
      expect(isCanonicalPath(bad), bad).toBe(false);
  });
});

describe('raw request targets the router and the guard could read differently (final review)', () => {
  const policy: Policy = {
    pentos: '1',
    service_id: 'routes-test',
    routes: { 'GET /events/:id': { scope: 'api:read', cost: 0 }, 'GET /events/vip': { scope: 'vip', cost: 5 } },
    per_human: { window: '1d', units: 100 },
    min_reputation: 0,
    require_bound: true,
  };
  function setup() {
    const chain = new FakeChain();
    const guard = pentosGuard({ policy, redis: new MemoryStore(), registry: new RegistryCache(chain), unsafeSkipBootCheck: true, logger: false });
    const k = generateKey();
    chain.agents.set(k.pubkeyHex, view(k.pubkeyHex, { scopes: ['api:read'] })); // no 'vip'
    return { guard, k };
  }
  /** Sends `target` byte for byte (fetch would drop a fragment), signed over that exact target. */
  function raw(port: number, target: string, k: { privateKeyHex: string; pubkeyHex: string }): Promise<string> {
    const ts = Math.floor(Date.now() / 1000);
    const nonce = randomBytes(16).toString('hex');
    const payload = requestPayload({ serviceId: policy.service_id, method: 'GET', pathAndQuery: target, bodySha256Hex: bodyHashHex(''), ts, nonceHex: nonce });
    const sig = signPayload(k.privateKeyHex, payload);
    const req =
      `GET ${target} HTTP/1.1\r\nHost: x\r\n${PENTOS_HEADERS.agent}: ${k.pubkeyHex}\r\n${PENTOS_HEADERS.ts}: ${ts}\r\n` +
      `${PENTOS_HEADERS.nonce}: ${nonce}\r\n${PENTOS_HEADERS.sig}: ${sig}\r\nConnection: close\r\n\r\n`;
    return new Promise((res, rej) => {
      const sock = net.connect(port, '127.0.0.1', () => sock.write(req));
      let d = '';
      sock.on('data', (c) => (d += c));
      sock.on('end', () => res(d));
      sock.on('error', rej);
    });
  }
  let server: Server;
  let app: FastifyInstance;
  let ep = 0;
  let fp = 0;
  const s1 = setup();
  const s2 = setup();
  beforeAll(async () => {
    const e = express();
    e.use(pentosExpress(s1.guard) as express.RequestHandler);
    e.get('/events/vip', (_q, r) => r.json({ secret: 'vip-only' }));
    e.get('/events/:id', (_q, r) => r.json({ id: 'public' }));
    server = e.listen(0);
    await new Promise((r) => server.once('listening', r));
    ep = (server.address() as AddressInfo).port;
    app = Fastify();
    await app.register(pentosFastify, { guard: s2.guard });
    app.get('/events/vip', async () => ({ secret: 'vip-only' }));
    app.get('/events/:id', async () => ({ id: 'public' }));
    await app.listen({ port: 0, host: '127.0.0.1' });
    fp = (app.server.address() as AddressInfo).port;
  });
  afterAll(async () => {
    await new Promise<void>((r) => server.close(() => r()));
    await app.close();
  });

  for (const [name, port, k] of [
    ['express', () => ep, () => s1.k],
    ['fastify', () => fp, () => s2.k],
  ] as const) {
    it(`${name}: '#' or ';' cannot reach the vip route under the :id scope`, async () => {
      expect(await raw(port(), '/events/vip', k())).toContain('scope_denied');
      for (const t of ['/events/vip#x', '/events/vip;x', '/events/42#frag']) {
        const r = await raw(port(), t, k());
        expect(r, t).not.toContain('vip-only');
        expect(r, t).toContain('non_canonical_path');
      }
      expect(await raw(port(), '/events/42', k())).toContain('"public"');
    });
  }
});
