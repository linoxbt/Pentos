import { beforeAll, describe, expect, it } from 'vitest';
import { PentosAgent } from '@pentos/agent';
import { pentosGuard, RegistryCache } from '@pentos/gateway';
import { FakeChain, view, DID_B } from '../../../packages/gateway/test/helpers';
import { __useGuardForTests, loadPolicy, store, snapshot, recordAttempt } from '@/lib/demo';
import { POST as buyTicket } from '@/app/tickets/route';
import { GET as events } from '@/app/events/route';
import { GET as attendees } from '@/app/attendees/route';
import { POST as resetRoute } from '@/app/admin/reset/route';
import { POST as eventRoute } from '@/app/admin/event/route';
import { HEAD as quotaProbe } from '@/app/pentos/v1/[...path]/route';
import { GET as discovery } from '@/app/.well-known/pentos.json/route';

process.env.DEMO_ADMIN_TOKEN = 'tkn';
const BASE = 'http://demo.test';
const admin = (path: string, body: unknown, token = 'tkn') =>
  new Request(`${BASE}${path}`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
const reset = async (mode: 'A' | 'B') => expect((await resetRoute(admin('/admin/reset', { mode }))).status).toBe(200);

const chain = new FakeChain();
const route = async (req: Request): Promise<Response> => {
  const p = new URL(req.url).pathname;
  if (p === '/tickets') return buyTicket(req);
  if (p === '/attendees') return attendees(req);
  if (p.startsWith('/pentos/v1/')) return quotaProbe(req);
  if (p === '/.well-known/pentos.json') return discovery();
  return new Response('nope', { status: 404 });
};
const f = (async (input: URL | string | Request, init?: RequestInit) => route(new Request(input, init))) as typeof fetch;
function agentOf(did = view('x').did_hash) {
  const { privateKeyHex, pubkeyHex } = PentosAgent.generate();
  chain.agents.set(pubkeyHex, view(pubkeyHex, { did_hash: did, scopes: ['tickets:buy'] }));
  return PentosAgent.fromKey(privateKeyHex, { fetch: f });
}
const code = (p: Promise<Response>) => p.then((r) => (r.status === 201 ? 'ok' : `http_${r.status}`), (e: { code?: string; message?: string }) => e.code ?? `ERR ${e.message}`);

beforeAll(async () => {
  __useGuardForTests(pentosGuard({ policy: { ...loadPolicy(), min_reputation: 0 }, redis: await store(), registry: new RegistryCache(chain), unsafeSkipBootCheck: true }));
});

describe('TicketDrop', () => {
  it('admin routes need the token', async () => {
    expect((await resetRoute(admin('/admin/reset', { mode: 'A' }, 'wrong'))).status).toBe(401);
    expect((await eventRoute(admin('/admin/event', { kind: 'note', text: 'x' }, ''))).status).toBe(401);
    expect((await eventRoute(admin('/admin/event', { kind: 'evil', text: 'x' }))).status).toBe(400);
  });

  it('Mode A: 50 keys x 2 concurrent requests sell exactly 20, max 2 per key', async () => {
    await reset('A');
    const keys = Array.from({ length: 50 }, (_, i) => `k${i}`);
    const res = await Promise.all(
      keys.flatMap((k) => [0, 1].map(() => buyTicket(new Request(`${BASE}/tickets`, { method: 'POST', headers: { 'x-api-key': k } })))),
    );
    expect(res.filter((r) => r.status === 201)).toHaveLength(20);
    expect(res.filter((r) => r.status === 409)).toHaveLength(80);
    const ev = (await (await events()).json()) as { events: Array<{ sold: number; remaining: number }>; mode: string };
    expect(ev).toMatchObject({ mode: 'A', events: [{ sold: 20, remaining: 0 }] });
    // per-key limit before sell-out
    await reset('A');
    const one = await Promise.all([0, 1, 2].map(() => buyTicket(new Request(`${BASE}/tickets`, { method: 'POST', headers: { 'x-api-key': 'solo' } }))));
    expect(one.map((r) => r.status).sort()).toEqual([201, 201, 429]);
    expect((await buyTicket(new Request(`${BASE}/tickets`, { method: 'POST' }))).status).toBe(401);
  });

  it('Mode B: 50 agents of one human get 2 tickets, another human still gets 2; reset reopens', async () => {
    await reset('B');
    const swarm = Array.from({ length: 50 }, () => agentOf());
    const r = await Promise.all(swarm.map((a) => code(a.fetch(`${BASE}/tickets`, { method: 'POST', body: '{}' }))));
    expect(r.filter((x) => x === 'ok')).toHaveLength(2);
    expect(r.filter((x) => x === 'human_quota_exhausted')).toHaveLength(48);
    const mate = agentOf(DID_B);
    expect([
      await code(mate.fetch(`${BASE}/tickets`, { method: 'POST', body: '{}' })),
      await code(mate.fetch(`${BASE}/tickets`, { method: 'POST', body: '{}' })),
      await code(mate.fetch(`${BASE}/tickets`, { method: 'POST', body: '{}' })),
    ]).toEqual(['ok', 'ok', 'human_quota_exhausted']);
    const snap = await snapshot();
    expect(snap).toMatchObject({ mode: 'B', sold: 4, remaining: 16 });
    expect(snap.cells.filter((c) => c && !c.ok && c.reason === 'human_quota_exhausted').length).toBeGreaterThanOrEqual(48);
    // same-day rerun after the admin reset
    await reset('B');
    expect(await code(swarm[0]!.fetch(`${BASE}/tickets`, { method: 'POST', body: '{}' }))).toBe('ok');
    // Mode A keys don't work in Mode B
    expect((await buyTicket(new Request(`${BASE}/tickets`, { method: 'POST', headers: { 'x-api-key': 'k' } }))).status).toBe(401);
  });

  it('scope_denied on /attendees, and the kill timer stops when every agent is refused', async () => {
    await reset('B');
    const a = agentOf();
    expect(await code(a.fetch(`${BASE}/attendees`))).toBe('scope_denied');
    const b = agentOf();
    await b.quota(BASE);
    expect((await eventRoute(admin('/admin/event', { kill: { owner: 'me1x', tx: 'AB', startedAt: Date.now() - 5 } }))).status).toBe(200);
    for (const x of [a, b]) chain.agents.set(x.pubkeyHex, view(x.pubkeyHex, { valid: false, reason: 'epoch' }));
    // the real gateway evicts on the revoke_all event; here the cache is cold for these keys
    (await import('@/lib/demo')).__useGuardForTests(
      pentosGuard({ policy: { ...loadPolicy(), min_reputation: 0 }, redis: await store(), registry: new RegistryCache(chain), unsafeSkipBootCheck: true }),
    );
    expect(await a.quota(BASE).catch((e: { code: string }) => e.code)).toBe('epoch');
    let k = (await snapshot()).kill!;
    expect(k.firstMs).toBeGreaterThanOrEqual(0);
    expect(k.allMs).toBeUndefined();
    expect(await b.quota(BASE).catch((e: { code: string }) => e.code)).toBe('epoch');
    k = (await snapshot()).kill!;
    expect(k.allMs).toBeGreaterThanOrEqual(k.firstMs!);
    expect(k.refused).toHaveLength(2);
    void recordAttempt;
  });
});
