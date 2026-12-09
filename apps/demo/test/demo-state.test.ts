import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryStore } from '@pentos/gateway';

type DemoMod = typeof import('@/lib/demo');

/**
 * A fresh copy of lib/demo (and the routes that import it), as a second server
 * instance would load it: no process state in common, only the store passed in.
 */
async function instance(shared: MemoryStore): Promise<DemoMod> {
  vi.resetModules();
  delete (globalThis as { __ticketdropProc?: unknown }).__ticketdropProc;
  const m = await import('@/lib/demo');
  m.__useStoreForTests(shared);
  return m;
}

const ENV_KEYS = ['NETLIFY', 'NODE_ENV', 'DEMO_ALLOW_MEMORY_STORE', 'UPSTASH_REDIS_REST_URL', 'UPSTASH_REDIS_REST_TOKEN', 'REDIS_URL', 'PENTOS_RPC', 'PENTOS_CONTRACT'];
let saved: Record<string, string | undefined> = {};
beforeEach(() => {
  saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  for (const k of ENV_KEYS) if (k !== 'NODE_ENV') delete process.env[k];
  process.env.DEMO_ADMIN_TOKEN = 'tkn';
});
afterEach(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

const PK = (c: string) => `02${c.repeat(64)}`;

describe('demo state lives in the store (B1)', () => {
  it('two instances sharing one store agree on mode, tickets, grid, feed and kill', async () => {
    const shared = new MemoryStore();
    const a = await instance(shared);
    const b = await instance(shared);
    expect(a).not.toBe(b);

    await a.reset({ mode: 'B', apiKeys: ['k1'], agents: [PK('a')] });
    expect(await b.mode()).toBe('B');

    // 30 buyers on each instance, at once: exactly 20 sold across both
    const res = await Promise.all(Array.from({ length: 60 }, (_, i) => (i % 2 ? a : b).takeTicket(`k${i}`, 5)));
    expect(res.filter((r) => r.ok)).toHaveLength(20);
    expect(await a.sold()).toBe(20);
    expect((await b.snapshot()).sold).toBe(20);

    // a cell recorded on B is seen by A (its cached snapshot is invalidated by the version counter)
    const before = await a.snapshot();
    expect(before.cells.filter(Boolean)).toHaveLength(0);
    await b.recordAttempt(PK('a'), true, 'ok');
    const after = await a.snapshot();
    expect(after.cells.filter(Boolean)).toHaveLength(1);
    expect(after.cells[0]).toMatchObject({ who: PK('a'), ok: true });

    // feed and kill timer from A, read on B, with server-computed elapsedMs
    await a.pushFeed({ kind: 'note', text: 'hello' });
    await a.startKill({ owner: 'me1owner', agoMs: 250, source: 'swarm' });
    const s = await b.snapshot();
    expect(s.feed.some((f) => f.text === 'hello')).toBe(true);
    expect(s.kill).toMatchObject({ owner: 'me1owner', source: 'swarm', done: false });
    expect(s.kill!.elapsedMs).toBeGreaterThanOrEqual(250);

    // a reset on B reopens tickets for A
    await b.reset({ mode: 'A' });
    expect(await a.mode()).toBe('A');
    expect(await a.sold()).toBe(0);
    expect((await a.snapshot()).kill).toBeNull();
  });

  it('feed is a bounded ring, newest first', async () => {
    const d = await instance(new MemoryStore());
    for (let i = 0; i < 45; i++) await d.pushFeed({ kind: 'note', text: `n${i}` });
    const f = (await d.snapshot()).feed;
    expect(f).toHaveLength(30);
    expect(f[0]!.text).toBe('n44');
    expect(f[29]!.text).toBe('n15');
  });
});

describe('no shared store in production (B1)', () => {
  it('storeProblem', async () => {
    const d = await instance(new MemoryStore());
    expect(d.storeProblem({})).toBeNull(); // local dev
    expect(d.storeProblem({ NODE_ENV: 'development' })).toBeNull();
    expect(d.storeProblem({ NETLIFY: 'true' })).toMatch(/no shared store/);
    expect(d.storeProblem({ NODE_ENV: 'production' })).toMatch(/UPSTASH_REDIS_REST_URL/);
    expect(d.storeProblem({ NODE_ENV: 'production', DEMO_ALLOW_MEMORY_STORE: '1' })).toBeNull();
    expect(d.storeProblem({ NETLIFY: 'true', UPSTASH_REDIS_REST_URL: 'https://x', UPSTASH_REDIS_REST_TOKEN: 't' })).toBeNull();
    expect(d.storeProblem({ NETLIFY: 'true', UPSTASH_REDIS_REST_URL: 'https://x' })).not.toBeNull();
    expect(d.storeProblem({ NETLIFY: 'true', REDIS_URL: 'redis://x' })).toBeNull();
  });

  it('mutating routes answer 503 demo_not_configured on Netlify without Redis', async () => {
    await instance(new MemoryStore());
    process.env.NETLIFY = 'true';
    const { POST: tickets } = await import('@/app/tickets/route');
    const { POST: resetRoute } = await import('@/app/admin/reset/route');
    const r = await tickets(new Request('http://d/tickets', { method: 'POST', headers: { 'x-api-key': 'k' } }));
    expect(r.status).toBe(503);
    expect(await r.json()).toMatchObject({ error: 'demo_not_configured' });
    const r2 = await resetRoute(new Request('http://d/admin/reset', { method: 'POST', headers: { authorization: 'Bearer tkn' }, body: '{}' }));
    expect(r2.status).toBe(503);
    // reads stay up so /live can say what is going on
    const { GET: live } = await import('@/app/api/live/route');
    const l = await live();
    expect(l.status).toBe(200);
    expect(await l.json()).toMatchObject({ configured: false, chain: false });
  });
});

describe('admin token', () => {
  it('safeEqual compares in constant time over hashes', async () => {
    const d = await instance(new MemoryStore());
    expect(d.safeEqual('Bearer abc', 'Bearer abc')).toBe(true);
    expect(d.safeEqual('Bearer abc', 'Bearer abd')).toBe(false);
    expect(d.safeEqual('', 'Bearer abc')).toBe(false);
    expect(d.safeEqual('Bearer abcdefghijklmnop', 'Bearer a')).toBe(false);
  });
  it('adminOk needs the configured token', async () => {
    const d = await instance(new MemoryStore());
    const req = (h?: string) => new Request('http://d/admin/reset', { method: 'POST', headers: h ? { authorization: h } : {} });
    expect(d.adminOk(req('Bearer tkn'))).toBe(true);
    expect(d.adminOk(req('Bearer tkn2'))).toBe(false);
    expect(d.adminOk(req())).toBe(false);
    delete process.env.DEMO_ADMIN_TOKEN;
    expect(d.adminOk(req('Bearer '))).toBe(false);
  });
});

describe('grid admission (S11)', () => {
  it('gridAdmits: verified principals and allowlisted keys only', async () => {
    const d = await instance(new MemoryStore());
    const run = { apiKeys: ['good'], agents: [PK('a')] };
    expect(d.gridAdmits(run, 'key:good')).toBe(true);
    expect(d.gridAdmits(run, 'key:junk')).toBe(false);
    expect(d.gridAdmits(run, PK('a'))).toBe(true);
    expect(d.gridAdmits(run, PK('b'))).toBe(false);
    expect(d.gridAdmits(run, 'unsigned')).toBe(false);
    expect(d.gridAdmits(run, PK('b'), { principal: 'deadbeef' })).toBe(true);
    expect(d.gridAdmits(run, PK('b'), { principal: 'not-hex!' })).toBe(false);
  });

  it('junk keys and unsigned requests never reach the grid; the grid is capped at 50', async () => {
    const d = await instance(new MemoryStore());
    const keys = Array.from({ length: 60 }, (_, i) => `swarm${i}`);
    await d.reset({ mode: 'A', apiKeys: keys });
    const { POST: tickets } = await import('@/app/tickets/route');
    for (const k of ['junk1', 'junk2', 'x'.repeat(300)]) {
      await tickets(new Request('http://d/tickets', { method: 'POST', headers: { 'x-api-key': k } }));
    }
    await d.recordAttempt('unsigned', false, 'bad_signature');
    await d.recordAttempt(PK('c'), false, 'unknown_agent');
    expect((await d.snapshot()).cells.filter(Boolean)).toHaveLength(0);
    await Promise.all(keys.map((k) => tickets(new Request('http://d/tickets', { method: 'POST', headers: { 'x-api-key': k } }))));
    const cells = (await d.snapshot()).cells;
    expect(cells).toHaveLength(50);
    expect(cells.filter(Boolean)).toHaveLength(50);
    expect(cells.every((c) => c && keys.includes(c.who.replace(/^key:/, '')))).toBe(true);
  });

  it('reset trims and validates the allowlist', async () => {
    const d = await instance(new MemoryStore());
    const r = await d.reset({ mode: 'B', apiKeys: [...Array.from({ length: 300 }, (_, i) => `k${i}`), 42, 'bad key with spaces'], agents: [PK('a'), 'zz', PK('a')] });
    expect(r.allowlist).toEqual({ apiKeys: 200, agents: 1 });
  });
});

describe('kill timer (M6)', () => {
  it('starts on the first refusal of a serving agent, counts only that principal, finishes when all its cells are refused', async () => {
    const d = await instance(new MemoryStore());
    await d.reset({ mode: 'B' });
    const mine = [PK('1'), PK('2'), PK('3')];
    const other = PK('9');
    for (const a of mine) await d.recordAttempt(a, true, 'ok', { principal: 'aaaaaaaa', owner: 'me1alice' });
    await d.recordAttempt(other, true, 'ok', { principal: 'bbbbbbbb', owner: 'me1bob' });
    expect((await d.snapshot()).kill).toBeNull();

    await d.recordAttempt(mine[0]!, false, 'revoked', { principal: 'aaaaaaaa' });
    let k = (await d.snapshot()).kill!;
    expect(k).toMatchObject({ source: 'first_refusal', principal: 'aaaaaaaa', refused: 1, agents: 3, done: false });
    expect(k.firstMs).toBe(0);

    // another human's refusal does not count towards this kill
    await d.recordAttempt(other, false, 'revoked', { principal: 'bbbbbbbb' });
    await d.recordAttempt(mine[1]!, false, 'revoked', { principal: 'aaaaaaaa' });
    k = (await d.snapshot()).kill!;
    expect(k.refused).toBe(2);
    expect(k.done).toBe(false);
    // the same agent twice counts once
    await d.recordAttempt(mine[1]!, false, 'revoked', { principal: 'aaaaaaaa' });
    await d.recordAttempt(mine[2]!, false, 'epoch', { principal: 'aaaaaaaa' });
    k = (await d.snapshot()).kill!;
    expect(k).toMatchObject({ refused: 3, done: true });
    expect(k.allMs).toBeGreaterThanOrEqual(0);
    expect(k.elapsedMs).toBe(k.allMs);
  });

  it('a swarm report (agoMs) and the chain event merge into one timer for the owner', async () => {
    const d = await instance(new MemoryStore());
    await d.reset({ mode: 'B' });
    await d.recordAttempt(PK('1'), true, 'ok', { principal: 'aaaaaaaa', owner: 'me1alice' });
    await d.recordAttempt(PK('9'), true, 'ok', { principal: 'bbbbbbbb', owner: 'me1bob' });
    d.onChainEvents(
      [{ type: 'wasm-revoke_all', attributes: [{ key: '_contract_address', value: 'me1contract' }, { key: 'owner', value: 'me1alice' }] }] as never,
      'me1contract',
    );
    await new Promise((r) => setTimeout(r, 30));
    await d.startKill({ owner: 'me1alice', tx: 'ABCD', agoMs: 400, source: 'swarm' });
    const k = (await d.snapshot()).kill!;
    expect(k).toMatchObject({ owner: 'me1alice', principal: 'aaaaaaaa', tx: 'ABCD', source: 'swarm', agents: 1 });
    expect(k.elapsedMs).toBeGreaterThanOrEqual(400);
    // bob's agent is refused for another reason: no effect
    await d.recordAttempt(PK('9'), false, 'revoked', { principal: 'bbbbbbbb' });
    expect((await d.snapshot()).kill!.refused).toBe(0);
    await d.recordAttempt(PK('1'), false, 'revoked', { principal: 'aaaaaaaa' });
    expect((await d.snapshot()).kill).toMatchObject({ refused: 1, done: true });
  });

  it('events for another contract are ignored', async () => {
    const d = await instance(new MemoryStore());
    await d.reset({ mode: 'B' });
    d.onChainEvents([{ type: 'wasm-revoke_all', attributes: [{ key: '_contract_address', value: 'me1other' }] }] as never, 'me1contract');
    await new Promise((r) => setTimeout(r, 20));
    expect((await d.snapshot()).kill).toBeNull();
  });
});

describe('without a chain (M4)', () => {
  it('discovery is built from the policy; /pentos/v1 answers a clean not_configured', async () => {
    const d = await instance(new MemoryStore());
    const disc = await d.discovery();
    expect(disc).toMatchObject({ pentos: '1', service_id: d.loadPolicy().service_id, gateway_pubkey: '' });
    expect(disc.policy_hash).toMatch(/^[0-9a-f]{64}$/);
    const { GET: wk } = await import('@/app/.well-known/pentos.json/route');
    const r = await wk();
    expect(r.status).toBe(200);
    expect(r.headers.get('access-control-allow-origin')).toBe('*');

    const { GET, HEAD } = await import('@/app/pentos/v1/[...path]/route');
    for (const res of [await GET(new Request('http://d/pentos/v1/human/ab')), await HEAD(new Request('http://d/pentos/v1/quota', { method: 'HEAD' }))]) {
      expect(res.status).toBe(503);
    }
    const g = await GET(new Request('http://d/pentos/v1/human/ab'));
    const text = await g.text();
    expect(JSON.parse(text)).toMatchObject({ error: 'not_configured' });
    expect(text).not.toMatch(/pentosGuard|chain\.rpc/);
  });
});
