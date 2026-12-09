import { describe, expect, it } from 'vitest';
import { PentosAgent, PentosError } from '@pentos/agent';
import { PENTOS_HEADERS, signPayload, requestPayload, bodyHashHex, generateKey, type Policy } from '@pentos/shared';
import {
  MemoryStore,
  pentosGuard,
  createPentosGuard,
  policyHash,
  canonicalPolicyJson,
  validatePolicy,
  PolicyHashMismatchError,
  RegistryCache,
  withPentos,
} from '../src/index';
import { DID_A, DID_B, FakeChain, POLICY, view } from './helpers';

const BASE = 'http://svc.test';
const GW_PUB = '03' + 'cd'.repeat(32);

function setup(policy: Policy = POLICY) {
  const chain = new FakeChain();
  let t = 1_764_245_000_000;
  const now = () => t;
  const store = new MemoryStore(now);
  const registry = new RegistryCache(chain, { now });
  const guard = pentosGuard({ policy, redis: store, registry, now, unsafeSkipBootCheck: true, gatewayPubkey: GW_PUB });
  const seen: unknown[] = [];
  const handler = withPentos(async (req) => {
    const body = await req.text();
    seen.push({ pentos: req.pentos, body });
    return Response.json({ ok: true, body });
  }, guard);
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) =>
    handler(new Request(input, init), {})) as typeof fetch;
  const mk = (over: Parameters<typeof view>[1] = {}) => {
    const { agent } = PentosAgent.generate({ fetch: fetchImpl, now });
    chain.agents.set(agent.pubkeyHex, view(agent.pubkeyHex, over));
    return agent;
  };
  return { chain, store, guard, registry, mk, fetchImpl, seen, now, advance: (ms: number) => (t += ms) };
}

async function rejects(p: Promise<unknown>, status: number, code: string) {
  const e = await p.then(
    () => undefined,
    (err: unknown) => err,
  );
  expect(e, `expected ${code}`).toBeInstanceOf(PentosError);
  expect(e).toMatchObject({ status, code });
  return e as PentosError;
}

const buy = (a: PentosAgent, body = '{"qty":1}') =>
  a.fetch(`${BASE}/tickets`, { method: 'POST', body, headers: { 'content-type': 'application/json' } });

describe('policy', () => {
  it('hash is RFC 8785 canonical: key order and whitespace do not matter', () => {
    const { require_bound, ...rest } = POLICY;
    const shuffled = { require_bound, ...rest } as Policy; // different key order
    expect(policyHash(shuffled)).toBe(policyHash(POLICY));
    const canon = canonicalPolicyJson(POLICY);
    expect(canon).not.toMatch(/[\n\t]|": |, "/); // no insignificant whitespace (route keys keep their space)
    expect(canon.startsWith('{"min_reputation":300,"pentos":"1","per_agent":')).toBe(true);
    // fixed vector for the spec 11.3 example policy
    const spec: Policy = {
      pentos: '1',
      service_id: 'ticketdrop-demo',
      routes: { 'POST /tickets': { scope: 'tickets:buy', cost: 1 }, 'GET /events': { scope: 'api:read', cost: 0 } },
      per_human: { window: '1d', units: 2 },
      per_agent: { window: '1d', units: 2 },
      min_reputation: 300,
      require_bound: true,
    };
    expect(canonicalPolicyJson(spec)).toBe(
      '{"min_reputation":300,"pentos":"1","per_agent":{"units":2,"window":"1d"},"per_human":{"units":2,"window":"1d"},' +
        '"require_bound":true,"routes":{"GET /events":{"cost":0,"scope":"api:read"},"POST /tickets":{"cost":1,"scope":"tickets:buy"}},' +
        '"service_id":"ticketdrop-demo"}',
    );
  });

  it('rejects malformed policies', () => {
    const bad = (p: object) => () => validatePolicy({ ...POLICY, ...p });
    expect(bad({ pentos: '2' })).toThrow(/pentos/);
    expect(bad({ routes: {} })).toThrow(/routes/);
    expect(bad({ routes: { 'tickets': { scope: 'x', cost: 1 } } })).toThrow(/POST \/path/);
    expect(bad({ routes: { 'POST /t': { scope: 'x', cost: -1 } } })).toThrow(/cost/);
    expect(bad({ per_human: { window: '2d', units: 1 } })).toThrow(/window/);
    expect(bad({ min_reputation: 1001 })).toThrow(/min_reputation/);
  });
});

describe('boot check', () => {
  const svc = (policy_hash: string) => ({ operator: 'me1op', gateway_pubkey: GW_PUB, policy_hash, url: BASE, verified: true });

  it('refuses to start when the on-chain policy hash differs', async () => {
    const chain = new FakeChain();
    chain.services.set(POLICY.service_id, svc('00'.repeat(32)));
    const p = createPentosGuard({ policy: POLICY, redis: new MemoryStore(), registry: chain });
    await expect(p).rejects.toBeInstanceOf(PolicyHashMismatchError);
  });

  it('refuses to start when the service is not registered', async () => {
    const p = createPentosGuard({ policy: POLICY, redis: new MemoryStore(), registry: new FakeChain() });
    await expect(p).rejects.toThrow(/not registered/);
  });

  it('starts when hashes match and serves discovery with the on-chain gateway key', async () => {
    const chain = new FakeChain();
    chain.services.set(POLICY.service_id, svc(policyHash(POLICY)));
    const g = await createPentosGuard({
      policy: POLICY,
      redis: new MemoryStore(),
      registry: chain,
      chain: { chainId: 'pentos-devnet-1', rpc: 'http://x' },
      contract: 'me1contract',
    });
    expect(g.discovery()).toMatchObject({
      pentos: '1',
      service_id: POLICY.service_id,
      chain_id: 'pentos-devnet-1',
      contract: 'me1contract',
      policy_hash: policyHash(POLICY),
      gateway_pubkey: GW_PUB,
    });
  });

  it('a guard that failed its boot check answers 503, never serves', async () => {
    const chain = new FakeChain();
    chain.services.set(POLICY.service_id, svc('00'.repeat(32)));
    const g = pentosGuard({ policy: POLICY, redis: new MemoryStore(), registry: chain });
    await expect(g.ready()).rejects.toBeInstanceOf(PolicyHashMismatchError);
    const out = await g.handle({ method: 'GET', url: '/events', header: () => undefined, body: null });
    expect(out).toMatchObject({ kind: 'respond', status: 503 });
  });
});

describe('pipeline: success path', () => {
  it('passes a signed request, attaches req.pentos and sets quota headers', async () => {
    const s = setup();
    const a = s.mk();
    const res = await buy(a);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, body: '{"qty":1}' });
    expect(res.headers.get(PENTOS_HEADERS.remaining)).toBe('1');
    expect(res.headers.get(PENTOS_HEADERS.principal)).toBe(DID_A.slice(0, 8));
    const resets = Number(res.headers.get(PENTOS_HEADERS.resetsAt));
    expect(resets % 86400).toBe(0);
    expect(resets).toBeGreaterThan(s.now() / 1000);
    expect(s.seen[0]).toMatchObject({
      pentos: { didHash: DID_A, agent: a.pubkeyHex, remaining: 1, cost: 1, route: 'POST /tickets', reputation: 500 },
    });
  });

  it('accounts usage per human per epoch for receipts', async () => {
    const s = setup();
    const a1 = s.mk();
    const b1 = s.mk({ did_hash: DID_B });
    await buy(a1);
    await buy(b1);
    await buy(b1);
    expect(await s.guard.usage(s.guard.currentEpoch())).toEqual({ [DID_A]: '1', [DID_B]: '2' });
  });

  it('cost-0 routes and :param routes work and do not consume quota', async () => {
    const s = setup();
    const a = s.mk();
    for (let i = 0; i < 5; i++) expect((await a.fetch(`${BASE}/events/42?x=1`)).status).toBe(200);
    expect((await a.fetch(`${BASE}/events`)).headers.get(PENTOS_HEADERS.remaining)).toBe('2');
  });

  it('quota() is a signed HEAD probe that consumes nothing', async () => {
    const s = setup();
    const a = s.mk();
    expect(await a.quota(BASE)).toMatchObject({ remaining: 2 });
    await buy(a);
    expect((await a.quota(BASE)).remaining).toBe(1);
    expect((await a.quota(BASE)).remaining).toBe(1);
  });

  it('serves discovery and the agent auto-discovers the service id', async () => {
    const s = setup();
    const a = s.mk();
    const d = await a.discover(BASE);
    expect(d).toMatchObject({ pentos: '1', service_id: POLICY.service_id, policy_hash: policyHash(POLICY), gateway_pubkey: GW_PUB });
    expect(d.policy).toEqual(POLICY);
  });
});

describe('pipeline: every rejection code (spec 11.8)', () => {
  it('401 missing_headers', async () => {
    const s = setup();
    const res = await s.fetchImpl(`${BASE}/tickets`, { method: 'POST' });
    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({ error: 'missing_headers', docs: expect.stringContaining('#missing_headers') });
    expect(res.headers.get('content-type')).toMatch(/application\/json/);
  });

  it('401 stale_request (clock skew beyond 60 s either way)', async () => {
    const s = setup();
    const a = s.mk();
    const late = PentosAgent.fromKey(generateKey().privateKeyHex, { fetch: s.fetchImpl, now: () => s.now() - 61_000 });
    s.chain.agents.set(late.pubkeyHex, view(late.pubkeyHex));
    await rejects(late.fetch(`${BASE}/events`, { serviceId: POLICY.service_id }), 401, 'stale_request');
    const early = PentosAgent.fromKey(generateKey().privateKeyHex, { fetch: s.fetchImpl, now: () => s.now() + 61_000 });
    await rejects(early.fetch(`${BASE}/events`, { serviceId: POLICY.service_id }), 401, 'stale_request');
    const ok = PentosAgent.fromKey(generateKey().privateKeyHex, { fetch: s.fetchImpl, now: () => s.now() - 59_000 });
    s.chain.agents.set(ok.pubkeyHex, view(ok.pubkeyHex));
    expect((await ok.fetch(`${BASE}/events`, { serviceId: POLICY.service_id })).status).toBe(200);
    void a;
  });

  it('401 replayed (same nonce twice)', async () => {
    const s = setup();
    const a = s.mk();
    const headers = a.signRequest({ serviceId: POLICY.service_id, method: 'GET', url: `${BASE}/events` });
    expect((await s.fetchImpl(`${BASE}/events`, { headers })).status).toBe(200);
    const res = await s.fetchImpl(`${BASE}/events`, { headers });
    expect(res.status).toBe(401);
    expect((await res.json()).error).toBe('replayed');
  });

  it('401 bad_signature (body, path, method or service tampered)', async () => {
    const s = setup();
    const a = s.mk();
    const sid = POLICY.service_id;
    const h1 = a.signRequest({ serviceId: sid, method: 'POST', url: `${BASE}/tickets`, body: '{"qty":1}' });
    const r1 = await s.fetchImpl(`${BASE}/tickets`, { method: 'POST', headers: h1, body: '{"qty":9}' });
    expect((await r1.json()).error).toBe('bad_signature');
    const h2 = a.signRequest({ serviceId: sid, method: 'GET', url: `${BASE}/events` });
    const r2 = await s.fetchImpl(`${BASE}/events?all=1`, { headers: h2 });
    expect((await r2.json()).error).toBe('bad_signature');
    const h3 = a.signRequest({ serviceId: 'other-service', method: 'GET', url: `${BASE}/events` });
    const r3 = await s.fetchImpl(`${BASE}/events`, { headers: h3 });
    expect((await r3.json()).error).toBe('bad_signature');
    const h4 = { ...a.signRequest({ serviceId: sid, method: 'GET', url: `${BASE}/events` }), [PENTOS_HEADERS.sig]: 'zz' };
    expect((await (await s.fetchImpl(`${BASE}/events`, { headers: h4 })).json()).error).toBe('bad_signature');
  });

  it('signature is verified before the replay nonce is written', async () => {
    const s = setup();
    const { privateKeyHex } = generateKey();
    const nonce = 'ab'.repeat(16);
    const ts = Math.floor(s.now() / 1000);
    const payload = requestPayload({
      serviceId: POLICY.service_id,
      method: 'GET',
      pathAndQuery: '/events',
      bodySha256Hex: bodyHashHex(''),
      ts,
      nonceHex: nonce,
    });
    const real = PentosAgent.fromKey(privateKeyHex, { fetch: s.fetchImpl, now: s.now });
    s.chain.agents.set(real.pubkeyHex, view(real.pubkeyHex));
    const good = {
      [PENTOS_HEADERS.agent]: real.pubkeyHex,
      [PENTOS_HEADERS.ts]: String(ts),
      [PENTOS_HEADERS.nonce]: nonce,
      [PENTOS_HEADERS.sig]: signPayload(privateKeyHex, payload),
    };
    const forgedForReal = { ...good, [PENTOS_HEADERS.sig]: signPayload(generateKey().privateKeyHex, payload) };
    // an attacker who knows the pubkey forges a request carrying the agent's next nonce
    expect((await (await s.fetchImpl(`${BASE}/events`, { headers: forgedForReal })).json()).error).toBe('bad_signature');
    // the nonce was not burned: the real agent can still use it
    expect((await s.fetchImpl(`${BASE}/events`, { headers: good })).status).toBe(200);
  });

  it('401 unknown_agent', async () => {
    const s = setup();
    const { agent } = PentosAgent.generate({ fetch: s.fetchImpl, now: s.now });
    await rejects(agent.fetch(`${BASE}/events`), 401, 'unknown_agent');
  });

  it.each(['revoked', 'expired', 'epoch'] as const)('401 %s', async (reason) => {
    const s = setup();
    const a = s.mk({ valid: false, reason });
    const e = await rejects(buy(a), 401, reason);
    expect((e.body as { principal: string }).principal).toBe(DID_A.slice(0, 8));
  });

  it('403 principal_unbound when the policy requires binding', async () => {
    const s = setup();
    const a = s.mk({ valid: false, reason: 'unbound' });
    await rejects(buy(a), 403, 'principal_unbound');
    const lax = setup({ ...POLICY, require_bound: false, min_reputation: 0 });
    const b = lax.mk({ valid: false, reason: 'unbound' });
    expect((await buy(b)).status).toBe(200);
  });

  it('403 scope_denied', async () => {
    const s = setup();
    const a = s.mk({ scopes: ['api:read'] });
    expect((await a.fetch(`${BASE}/events`)).status).toBe(200);
    await rejects(buy(a), 403, 'scope_denied');
  });

  it('403 low_reputation', async () => {
    const s = setup();
    s.chain.reps.set('me1ownera', 299);
    await rejects(buy(s.mk()), 403, 'low_reputation');
    s.chain.reps.set('me1ownera', 300);
    s.registry.evictOwner('me1ownera');
    expect((await buy(s.mk())).status).toBe(200);
  });

  it('404 route_not_in_policy (method and path both matter)', async () => {
    const s = setup();
    const a = s.mk();
    await rejects(a.fetch(`${BASE}/admin`), 404, 'route_not_in_policy');
    await rejects(a.fetch(`${BASE}/events`, { method: 'DELETE' }), 404, 'route_not_in_policy');
    await rejects(a.fetch(`${BASE}/events/1/2`), 404, 'route_not_in_policy');
  });

  it('429 human_quota_exhausted is shared across all agents of one human', async () => {
    const s = setup();
    const [a1, a2, a3] = [s.mk(), s.mk(), s.mk()];
    const other = s.mk({ did_hash: DID_B });
    expect((await buy(a1)).status).toBe(200);
    expect((await buy(a2)).status).toBe(200);
    const e = await rejects(buy(a3), 429, 'human_quota_exhausted');
    expect(e.remaining).toBe(0);
    expect(e.resetsAt! % 86400).toBe(0);
    await rejects(buy(a1), 429, 'human_quota_exhausted');
    // a different human is unaffected
    expect((await buy(other)).status).toBe(200);
    // the window rolls over
    s.advance(86_400_000);
    expect((await buy(a3)).status).toBe(200);
  });

  it('429 agent_quota_exhausted', async () => {
    const s = setup({ ...POLICY, per_human: { window: '1d', units: 10 }, per_agent: { window: '1h', units: 1 } });
    const [a1, a2] = [s.mk(), s.mk()];
    expect((await buy(a1)).status).toBe(200);
    const e = await rejects(buy(a1), 429, 'agent_quota_exhausted');
    expect(e.resetsAt! % 3600).toBe(0);
    expect((await buy(a2)).status).toBe(200);
    // the refused request did not consume human quota
    expect((await a1.quota(BASE)).remaining).toBe(8);
  });

  it('503 registry_unavailable when the chain cannot be read (fail closed)', async () => {
    const s = setup();
    const a = s.mk();
    s.chain.down = true;
    await rejects(buy(a), 503, 'registry_unavailable');
  });
});

describe('registry cache', () => {
  it('caches 20 s, dedupes concurrent misses, and serves stale only within the grace window (30 s in total, spec 5)', async () => {
    const chain = new FakeChain();
    let t = 0;
    const cache = new RegistryCache(chain, { now: () => t });
    const pk = '02' + '11'.repeat(32);
    chain.agents.set(pk, view(pk));
    await Promise.all(Array.from({ length: 20 }, () => cache.agent(pk)));
    expect(chain.calls.agent).toBe(1);
    t = 19_000;
    await cache.agent(pk);
    expect(chain.calls.agent).toBe(1);
    t = 21_000;
    await cache.agent(pk);
    expect(chain.calls.agent).toBe(2);
    chain.down = true;
    t = 21_000 + 25_000; // past TTL, within grace
    expect(await cache.agent(pk)).toMatchObject({ agent_pubkey: pk });
    t = 21_000 + 30_000; // the entry is 30 s old: fail closed
    await expect(cache.agent(pk)).rejects.toThrow(/registry unavailable/);
  });

  it('evicted entries are never served stale (a revoke must not be masked by an outage)', async () => {
    const chain = new FakeChain();
    const cache = new RegistryCache(chain, { now: () => 0 });
    const pk = '02' + '22'.repeat(32);
    chain.agents.set(pk, view(pk));
    await cache.agent(pk);
    cache.evictOwner('me1ownera');
    chain.down = true;
    await expect(cache.agent(pk)).rejects.toThrow(/registry unavailable/);
  });

  it('a revoke takes effect on the next request after eviction', async () => {
    const s = setup();
    const a = s.mk();
    expect((await a.fetch(`${BASE}/events`)).status).toBe(200);
    s.chain.agents.set(a.pubkeyHex, view(a.pubkeyHex, { valid: false, reason: 'epoch' }));
    expect((await a.fetch(`${BASE}/events`)).status).toBe(200); // cached up to 30 s
    s.registry.evictAgent(a.pubkeyHex);
    await rejects(a.fetch(`${BASE}/events`), 401, 'epoch');
  });
});
