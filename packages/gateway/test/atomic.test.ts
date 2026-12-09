import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PentosAgent } from '@pentos/agent';
import { PENTOS_HEADERS, type Policy } from '@pentos/shared';
import { IoRedisStore, UpstashStore, pentosGuard, RegistryCache, QUOTA_LUA, type PentosStore } from '../src/index';
import { DID_A, DID_B, FakeChain, POLICY, hasRedis, startRedis, view } from './helpers';

/**
 * Spec 11.4 / 17: the Lua script is the single point that enforces "50 agents,
 * 1 shared quota". These run against a real redis-server, with every request
 * going through the full guard (signature, registry, quota) concurrently.
 */
describe.skipIf(!hasRedis)('atomic quota on real Redis', () => {
  let redis: { url: string; stop: () => Promise<void> };
  let store: IoRedisStore;
  let raw: import('ioredis').Redis;

  beforeAll(async () => {
    redis = await startRedis();
    store = await IoRedisStore.connect(redis.url);
    const { Redis } = await import('ioredis');
    raw = new Redis(redis.url);
  });
  afterAll(async () => {
    await store?.close();
    raw?.disconnect();
    await redis?.stop();
  });

  async function swarm(policy: Policy, agentsPerHuman: number, humans: string[], requestsPerAgent: number, s: PentosStore) {
    const chain = new FakeChain();
    const t0 = Date.now();
    const guard = pentosGuard({
      policy,
      redis: s,
      registry: new RegistryCache(chain),
      unsafeSkipBootCheck: true,
    });
    const agents = humans.flatMap((did) =>
      Array.from({ length: agentsPerHuman }, () => {
        const { agent } = PentosAgent.generate();
        chain.agents.set(agent.pubkeyHex, view(agent.pubkeyHex, { did_hash: did, owner: `owner-${did.slice(0, 4)}` }));
        return { agent, did };
      }),
    );
    const body = '{"qty":1}';
    const jobs = agents.flatMap(({ agent, did }) =>
      Array.from({ length: requestsPerAgent }, () => async () => {
        const h = agent.signRequest({ serviceId: policy.service_id, method: 'POST', url: 'http://svc/tickets', body });
        const out = await guard.handle({
          method: 'POST',
          url: '/tickets',
          header: (n) => Object.entries(h).find(([k]) => k.toLowerCase() === n.toLowerCase())?.[1],
          body: new TextEncoder().encode(body),
        });
        return { did, agent: agent.pubkeyHex, out };
      }),
    );
    const results = await Promise.all(jobs.map((j) => j()));
    return { results, guard, t0 };
  }

  const policy = (humanUnits: number, agentUnits: number, sid: string): Policy => ({
    ...POLICY,
    service_id: sid,
    min_reputation: 0,
    per_human: { window: '1d', units: humanUnits },
    per_agent: { window: '1d', units: agentUnits },
  });

  it('200 concurrent requests from 50 agents of one human never exceed the shared quota', async () => {
    const { results, guard } = await swarm(policy(20, 0, 'atomic-a'), 50, [DID_A], 4, store);
    expect(results).toHaveLength(200);
    const ok = results.filter((r) => r.out.kind === 'next');
    const refused = results.filter((r) => r.out.kind === 'respond');
    expect(ok).toHaveLength(20);
    expect(refused).toHaveLength(180);
    for (const r of refused) {
      expect(r.out).toMatchObject({ status: 429, body: { error: 'human_quota_exhausted', remaining: 0 } });
    }
    // every success saw a distinct remaining value 19..0: no double-spend of a unit
    const remaining = ok.map((r) => (r.out.kind === 'next' ? r.out.ctx.remaining : -1)).sort((a, b) => a - b);
    expect(remaining).toEqual(Array.from({ length: 20 }, (_, i) => i));
    expect(await guard.usage(guard.currentEpoch())).toEqual({ [DID_A]: '20' });
    const keys = await raw.keys('pentos:qh:atomic-a:*');
    expect(keys).toHaveLength(1);
    expect(await raw.get(keys[0]!)).toBe('20');
    expect(await raw.ttl(keys[0]!)).toBeGreaterThan(86_000);
  });

  it('per-agent and per-human limits hold together under concurrency, per human', async () => {
    // 2 humans x 25 agents x 4 requests: agent limit 3, human limit 60
    const { results, guard } = await swarm(policy(60, 3, 'atomic-b'), 25, [DID_A, DID_B], 4, store);
    expect(results).toHaveLength(200);
    for (const did of [DID_A, DID_B]) {
      const mine = results.filter((r) => r.did === did);
      const ok = mine.filter((r) => r.out.kind === 'next');
      expect(ok).toHaveLength(60);
      const perAgent = new Map<string, number>();
      for (const r of ok) perAgent.set(r.agent, (perAgent.get(r.agent) ?? 0) + 1);
      expect(Math.max(...perAgent.values())).toBeLessThanOrEqual(3);
      const codes = new Set(mine.filter((r) => r.out.kind === 'respond').map((r) => (r.out as { body: { error: string } }).body.error));
      expect([...codes].every((c) => c === 'agent_quota_exhausted' || c === 'human_quota_exhausted')).toBe(true);
    }
    expect(await guard.usage(guard.currentEpoch())).toEqual({ [DID_A]: '60', [DID_B]: '60' });
  });

  it('replay cache is atomic too: the same signed request fired 50 times concurrently passes once', async () => {
    const chain = new FakeChain();
    const guard = pentosGuard({ policy: policy(100, 0, 'atomic-c'), redis: store, registry: new RegistryCache(chain), unsafeSkipBootCheck: true });
    const { agent } = PentosAgent.generate();
    chain.agents.set(agent.pubkeyHex, view(agent.pubkeyHex));
    const h = agent.signRequest({ serviceId: 'atomic-c', method: 'GET', url: 'http://svc/events' });
    const outs = await Promise.all(
      Array.from({ length: 50 }, () =>
        guard.handle({
          method: 'GET',
          url: '/events',
          header: (n) => Object.entries(h).find(([k]) => k.toLowerCase() === n.toLowerCase())?.[1],
          body: null,
        }),
      ),
    );
    expect(outs.filter((o) => o.kind === 'next')).toHaveLength(1);
    expect(outs.filter((o) => o.kind === 'respond' && o.body?.error === 'replayed')).toHaveLength(49);
    expect(await raw.ttl(`pentos:n:${agent.pubkeyHex}:${h[PENTOS_HEADERS.nonce]}`)).toBeGreaterThan(110);
  });

  it('UpstashStore maps to the same script semantics (createScript / SET NX EX)', async () => {
    // Drive UpstashStore through a client shim backed by the same real Redis.
    const shim = {
      set: (k: string, v: string, o: { nx: true; ex: number }) => raw.set(k, v, 'EX', o.ex, 'NX'),
      createScript: (script: string) => {
        expect(script).toBe(QUOTA_LUA);
        return { exec: (keys: string[], args: string[]) => raw.eval(script, keys.length, ...keys, ...args) };
      },
      mget: (...k: string[]) => raw.mget(...k),
      multi: () => raw.multi(),
      hgetall: (k: string) => raw.hgetall(k),
    };
    const up = new UpstashStore(shim as never);
    const { results } = await swarm(policy(7, 0, 'atomic-d'), 10, [DID_A], 3, up);
    expect(results.filter((r) => r.out.kind === 'next')).toHaveLength(7);
    expect(await up.claimNonce('pentos:n:test:x', 120)).toBe(true);
    expect(await up.claimNonce('pentos:n:test:x', 120)).toBe(false);
  });

  it('deletePrefix removes only keys under the prefix (memory and redis), and resetQuotas reopens the quota', async () => {
    const { MemoryStore } = await import('../src/index');
    for (const s of [new MemoryStore(), store] as PentosStore[]) {
      const tag = Math.random().toString(36).slice(2);
      await s.consume({ humanKey: `pentos:qh:svc-${tag}:a`, agentKey: `pentos:qa:svc-${tag}:x`, cost: 1, humanLimit: 5, agentLimit: 0, ttlSecs: 60 });
      await s.consume({ humanKey: `pentos:qh:svc-${tag}:b`, agentKey: `pentos:qa:svc-${tag}:y`, cost: 1, humanLimit: 5, agentLimit: 0, ttlSecs: 60 });
      await s.consume({ humanKey: `pentos:qh:other-${tag}:a`, agentKey: `pentos:qa:other-${tag}:x`, cost: 1, humanLimit: 5, agentLimit: 0, ttlSecs: 60 });
      await s.put(`pentos:l:svc-${tag}:1`, '[]', 60);
      // glob metacharacters in a prefix are literal
      expect(await s.deletePrefix(`pentos:qh:svc-*`)).toBe(0);
      expect(await s.deletePrefix(`pentos:qh:svc-${tag}:`)).toBe(2);
      expect((await s.peek(`pentos:qh:svc-${tag}:a`, `pentos:qa:svc-${tag}:x`)).human).toBe(0);
      expect((await s.peek(`pentos:qh:other-${tag}:a`, `pentos:qa:other-${tag}:x`)).human).toBe(1);
      expect(await s.get(`pentos:l:svc-${tag}:1`)).toBe('[]');
    }
    const chain = new FakeChain();
    const guard = pentosGuard({ policy: { ...POLICY, min_reputation: 0 }, redis: store, registry: new RegistryCache(chain), unsafeSkipBootCheck: true });
    const { withPentos } = await import('../src/adapters/next');
    const h = withPentos(async () => new Response('ok', { status: 201 }), guard);
    const f = (async (input: URL | string, init?: RequestInit) => h(new Request(input, init), undefined)) as typeof fetch;
    const { privateKeyHex, pubkeyHex } = PentosAgent.generate();
    chain.agents.set(pubkeyHex, view(pubkeyHex));
    const a = PentosAgent.fromKey(privateKeyHex, { fetch: f });
    const buy = () => a.fetch('https://svc.test/tickets', { method: 'POST', body: '{}' }).then((r) => r.status, (e: { code: string }) => e.code);
    expect([await buy(), await buy(), await buy()]).toEqual([201, 201, 'human_quota_exhausted']);
    expect(await guard.resetQuotas()).toBeGreaterThanOrEqual(1);
    expect(await buy()).toBe(201);
  });

  it('usage is accounted inside the quota script, refund undoes quota and usage, claim/release is a token lock', async () => {
    const { MemoryStore } = await import('../src/index');
    for (const s of [new MemoryStore(), store] as PentosStore[]) {
      const tag = Math.random().toString(36).slice(2);
      const args = {
        humanKey: `t:${tag}:h`,
        agentKey: `t:${tag}:a`,
        cost: 2,
        humanLimit: 3,
        agentLimit: 0,
        ttlSecs: 60,
        usageKey: `t:${tag}:u`,
        usageField: DID_A,
        usageTtlSecs: 120,
      };
      expect((await s.consume(args)).ok).toBe(true);
      expect(await s.hgetall(args.usageKey)).toEqual({ [DID_A]: '2' });
      // refused: nothing accounted
      expect((await s.consume(args)).ok).toBe(false);
      expect(await s.hgetall(args.usageKey)).toEqual({ [DID_A]: '2' });
      await s.refund!(args);
      expect(await s.peek(args.humanKey, args.agentKey)).toEqual({ human: 0, agent: 0 });
      expect(await s.hgetall(args.usageKey)).toEqual({});
      // never below zero
      await s.refund!(args);
      expect(await s.peek(args.humanKey, args.agentKey)).toEqual({ human: 0, agent: 0 });
      // lease lock
      expect(await s.claim!(`t:${tag}:lock`, 'one', 60)).toBe(true);
      expect(await s.claim!(`t:${tag}:lock`, 'two', 60)).toBe(false);
      await s.release!(`t:${tag}:lock`, 'two'); // not the holder: no effect
      expect(await s.claim!(`t:${tag}:lock`, 'two', 60)).toBe(false);
      await s.release!(`t:${tag}:lock`, 'one');
      expect(await s.claim!(`t:${tag}:lock`, 'two', 60)).toBe(true);
    }
    expect(await raw.ttl(`t:none`)).toBe(-2);
  });
});
