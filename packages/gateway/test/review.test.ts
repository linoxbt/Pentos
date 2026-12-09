/**
 * Regression tests for the independent review's gateway findings:
 * - agents of a detached principal are refused even when require_bound is off
 * - a flood of never-seen keys cannot starve lookups of known agents
 * - policy routes match the way Express and Fastify route (case, percent-escapes)
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import express from 'express';
import Fastify, { type FastifyInstance } from 'fastify';
import { PentosAgent } from '@pentos/agent';
import type { Policy } from '@pentos/shared';
import { MemoryStore, pentosGuard, RegistryCache, withPentos } from '../src/index';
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
    for (const ok of ['/', '/events/vip', '/a/b-c_d.e~f', '/x/%20y', '/q/%E2%82%AC']) expect(isCanonicalPath(ok), ok).toBe(true);
    for (const bad of ['events', 'http://x/events', '//x/events', '/a/../b', '/a/./b', '/a/%2e%2e/b', '/a%2Fb', '/a%5cb', '/a\\b', '/%76ip', '/%7E', '/%30'])
      expect(isCanonicalPath(bad), bad).toBe(false);
  });
});
