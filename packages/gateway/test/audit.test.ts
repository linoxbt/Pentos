import { afterEach, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:net';
import { PentosAgent } from '@pentos/agent';
import type { AgentView, PrincipalView, ReceiptView } from '@pentos/shared';
import {
  applyEvents,
  CometEventSource,
  CosmWasmChainReader,
  jsonLogger,
  MemoryStore,
  pentosGuard,
  policyHash,
  RegistryCache,
  RegistryWatcher,
  withPentos,
  type ChainEvent,
  type ChainWriter,
  type EventHandlers,
  type EventSource,
  type GuardOptions,
  type Logger,
  type PentosGuard,
  type ReceiptMsg,
  type ReportMsg,
} from '../src/index';
import { DID_A, DID_B, FakeChain, POLICY, view } from './helpers';

const CONTRACT = 'me1pentoscontract';
const BASE = 'http://svc.test';
const T0 = 1_764_245_000_000; // 200 s into a 600 s epoch

const ev = (type: string, attrs: Record<string, string>): ChainEvent => ({
  type,
  attributes: Object.entries({ _contract_address: CONTRACT, ...attrs }).map(([key, value]) => ({ key, value })),
});

function deferred<T = void>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((a, b) => {
    resolve = a;
    reject = b;
  });
  return { promise, resolve, reject };
}

/**
 * A chain whose reads see the state at the moment they start (an older block)
 * and only answer once `gate` opens: the shape of a slow RPC racing an event.
 */
class GatedChain extends FakeChain {
  gate?: Promise<void>;
  inflightNow = 0;
  maxInflight = 0;
  principals = new Map<string, PrincipalView>();
  receipts = new Map<string, ReceiptView>();
  override async agent(pk: string) {
    this.calls.agent++;
    if (this.down) throw new Error('ECONNREFUSED');
    const snapshot = this.agents.get(pk) ?? null;
    this.inflightNow++;
    this.maxInflight = Math.max(this.maxInflight, this.inflightNow);
    try {
      if (this.gate) await this.gate;
    } finally {
      this.inflightNow--;
    }
    return snapshot;
  }
}

class FakeSource implements EventSource {
  h?: EventHandlers;
  start(h: EventHandlers) {
    this.h = h;
  }
  stop() {}
}

class FakeWriter implements ChainWriter {
  address = 'me1operator';
  receipts: ReceiptMsg[] = [];
  reports: ReportMsg[] = [];
  fail?: Error;
  gate?: Promise<void>;
  onChain = new Map<number, string>();
  async submitReceipt(m: ReceiptMsg) {
    if (this.gate) await this.gate;
    if (this.fail) throw this.fail;
    if (this.onChain.has(m.epoch)) throw new Error('failed to execute message; message index: 0: ReceiptExists');
    this.onChain.set(m.epoch, m.merkle_root);
    this.receipts.push(m);
    return { txHash: 'R' + this.receipts.length };
  }
  async report(m: ReportMsg) {
    this.reports.push(m);
    return { txHash: 'P' + this.reports.length, id: this.reports.length, counted: false };
  }
}

class CaptureLog implements Logger {
  lines: Array<{ level: string; obj: Record<string, unknown>; msg?: string }> = [];
  info(obj: object, msg?: string) {
    this.lines.push({ level: 'info', obj: obj as Record<string, unknown>, msg });
  }
  warn(obj: object, msg?: string) {
    this.lines.push({ level: 'warn', obj: obj as Record<string, unknown>, msg });
  }
  error(obj: object, msg?: string) {
    this.lines.push({ level: 'error', obj: obj as Record<string, unknown>, msg });
  }
}

const guards: PentosGuard[] = [];
afterEach(async () => {
  for (const g of guards.splice(0)) await g.close();
});

type SetupOpts = Omit<Partial<GuardOptions>, 'chain'> & {
  chain?: FakeChain;
  store?: MemoryStore;
  handlerStatus?: number | (() => number);
  t0?: number;
  clock?: { t: number };
};

function setup(o: SetupOpts = {}) {
  const chain = o.chain ?? new FakeChain();
  const clock = o.clock ?? { t: o.t0 ?? T0 };
  const now = () => clock.t;
  const store = o.store ?? new MemoryStore(now);
  const log = new CaptureLog();
  const { chain: _c, store: _s, handlerStatus, t0: _t, clock: _k, ...rest } = o;
  const guard = pentosGuard({
    policy: { ...POLICY, min_reputation: 0 },
    redis: store,
    registry: new RegistryCache(chain, { now }),
    now,
    contract: CONTRACT,
    unsafeSkipBootCheck: true,
    watch: false,
    logger: log,
    receipts: { epochSecs: 600, auto: false },
    ...rest,
  });
  guards.push(guard);
  const handler = withPentos(async () => {
    const st = typeof handlerStatus === 'function' ? handlerStatus() : (handlerStatus ?? 200);
    return Response.json({ ok: st < 400 }, { status: st });
  }, guard);
  const fetchImpl = (async (i: RequestInfo | URL, init?: RequestInit) => handler(new Request(i, init), {})) as typeof fetch;
  const mk = (over: Partial<AgentView> = {}, agentNow = now) => {
    const { agent } = PentosAgent.generate({ fetch: fetchImpl, now: agentNow });
    chain.agents.set(agent.pubkeyHex, view(agent.pubkeyHex, over));
    return agent;
  };
  return { chain, guard, store, log, mk, fetchImpl, now, clock, advance: (ms: number) => (clock.t += ms) };
}

const code = (p: Promise<unknown>) => p.then(() => 'ok', (e: { code?: string }) => e.code ?? String(e));
const buy = (a: PentosAgent) => a.fetch(`${BASE}/tickets`, { method: 'POST', body: '{}' });

// ---------------------------------------------------------------- S1

describe('S1: a revocation is never undone by a read that started before it', () => {
  it('agent load in flight, agent_revoke arrives, load resolves valid: not cached, not served', async () => {
    const chain = new GatedChain();
    const cache = new RegistryCache(chain);
    const pk = '02' + '51'.repeat(32);
    chain.agents.set(pk, view(pk));
    const gate = deferred();
    chain.gate = gate.promise;
    const inFlight = cache.agent(pk); // reads the valid view, answer delayed
    await Promise.resolve();
    chain.agents.set(pk, view(pk, { valid: false, reason: 'revoked' }));
    applyEvents(cache, CONTRACT, [ev('wasm-agent_revoke', { owner: 'me1ownera', agent: pk })]);
    chain.gate = undefined;
    gate.resolve();
    expect(await inFlight).toMatchObject({ valid: false, reason: 'revoked' });
    expect(await cache.agent(pk)).toMatchObject({ valid: false, reason: 'revoked' });
  });

  it('same for revoke_all by owner on an agent that was not cached yet', async () => {
    const chain = new GatedChain();
    const cache = new RegistryCache(chain);
    const pk = '02' + '52'.repeat(32);
    chain.agents.set(pk, view(pk));
    const gate = deferred();
    chain.gate = gate.promise;
    const a = cache.agent(pk);
    const b = cache.agent(pk); // joins the same flight
    await Promise.resolve();
    chain.agents.set(pk, view(pk, { valid: false, reason: 'epoch' }));
    applyEvents(cache, CONTRACT, [ev('wasm-revoke_all', { owner: 'me1ownera', new_epoch: '1' })]);
    chain.gate = undefined;
    gate.resolve();
    expect(await a).toMatchObject({ valid: false, reason: 'epoch' });
    expect(await b).toMatchObject({ valid: false, reason: 'epoch' });
    expect(await cache.agent(pk)).toMatchObject({ valid: false });
  });

  it('end to end: a request whose registry read raced a revoke is refused', async () => {
    const chain = new GatedChain();
    const source = new FakeSource();
    const s = setup({ chain, watch: source });
    await s.guard.ready();
    source.h!.onUp();
    const a = s.mk();
    const gate = deferred();
    chain.gate = gate.promise;
    const req = code(a.fetch(`${BASE}/events`));
    await new Promise((r) => setTimeout(r, 5));
    chain.agents.set(a.pubkeyHex, view(a.pubkeyHex, { valid: false, reason: 'revoked' }));
    source.h!.onEvents([ev('wasm-agent_revoke', { owner: 'me1ownera', agent: a.pubkeyHex })]);
    chain.gate = undefined;
    gate.resolve();
    expect(await req).toBe('revoked');
    expect(await code(a.fetch(`${BASE}/events`))).toBe('revoked');
  });

  it('a poll that read before an eviction does not put the old view back', async () => {
    const chain = new GatedChain();
    const cache = new RegistryCache(chain);
    const watcher = new RegistryWatcher(cache, new FakeSource(), { contract: CONTRACT });
    const pk = '02' + '53'.repeat(32);
    chain.agents.set(pk, view(pk));
    await cache.agent(pk);
    const gate = deferred();
    chain.gate = gate.promise;
    const polled = watcher.poll();
    await Promise.resolve();
    chain.agents.set(pk, view(pk, { valid: false, reason: 'revoked' }));
    cache.evictAgent(pk);
    chain.gate = undefined;
    gate.resolve();
    expect(await polled).toBe(true);
    expect(await cache.agent(pk)).toMatchObject({ valid: false, reason: 'revoked' });
  });
});

// ---------------------------------------------------------------- S2

describe('S2: bounded caches and fan-out', () => {
  const randomPk = (i: number) => '02' + i.toString(16).padStart(64, '0');

  it('unknown keys are cached in a small separate LRU and never marked active', async () => {
    const chain = new FakeChain();
    const cache = new RegistryCache(chain, { maxNegative: 100, maxAgents: 50 });
    for (let i = 0; i < 2000; i++) expect(await cache.agent(randomPk(i))).toBeNull();
    for (let i = 0; i < 200; i++) {
      const pk = randomPk(100_000 + i);
      chain.agents.set(pk, view(pk));
      await cache.agent(pk);
    }
    const st = cache.stats();
    expect(st.negative).toBeLessThanOrEqual(100);
    expect(st.agents).toBeLessThanOrEqual(50);
    expect(st.active).toBe(200); // only agents found on-chain
    expect(cache.activeSince(60_000)).not.toContain(randomPk(0));
  });

  it('activeSince returns the most recent first and honours a limit', async () => {
    let t = 0;
    const chain = new FakeChain();
    const cache = new RegistryCache(chain, { now: () => t });
    const pks = [1, 2, 3].map((i) => randomPk(i));
    for (const pk of pks) {
      chain.agents.set(pk, view(pk));
      t += 1000;
      await cache.agent(pk);
    }
    expect(cache.activeSince(60_000, 2)).toEqual([pks[2], pks[1]]);
  });

  it('a poll re-reads at most maxPollAgents agents, with bounded concurrency', async () => {
    const chain = new GatedChain();
    const cache = new RegistryCache(chain);
    for (let i = 0; i < 50; i++) {
      const pk = randomPk(i);
      chain.agents.set(pk, view(pk));
      await cache.agent(pk);
    }
    const watcher = new RegistryWatcher(cache, new FakeSource(), { contract: CONTRACT, maxPollAgents: 10, pollConcurrency: 3 });
    chain.calls.agent = 0;
    chain.maxInflight = 0;
    chain.gate = new Promise((r) => setTimeout(r, 5));
    expect(await watcher.poll()).toBe(true);
    expect(chain.calls.agent).toBe(10);
    expect(chain.maxInflight).toBeLessThanOrEqual(3);
    // the 40 past the budget were not re-checked, so they are not served from cache either
    chain.gate = undefined;
    chain.calls.agent = 0;
    await cache.agent(randomPk(49)); // most recent: refreshed by the poll, still cached
    expect(chain.calls.agent).toBe(0);
    await cache.agent(randomPk(0)); // oldest: evicted, read from the chain again
    expect(chain.calls.agent).toBe(1);
  });

  it('chain loads are limited to maxConcurrentLoads at once', async () => {
    const chain = new GatedChain();
    const cache = new RegistryCache(chain, { maxConcurrentLoads: 4 });
    chain.gate = new Promise((r) => setTimeout(r, 10));
    await Promise.all(Array.from({ length: 40 }, (_, i) => cache.agent(randomPk(i))));
    expect(chain.calls.agent).toBe(40);
    expect(chain.maxInflight).toBeLessThanOrEqual(4);
  });

  it('a request from an unregistered key writes no replay nonce', async () => {
    const s = setup();
    await s.guard.ready();
    const before = s.store.size();
    for (let i = 0; i < 20; i++) {
      const { agent } = PentosAgent.generate({ fetch: s.fetchImpl, now: s.now });
      expect(await code(agent.fetch(`${BASE}/events`))).toBe('unknown_agent');
    }
    expect(s.store.size()).toBe(before);
    // a known agent still gets replay protection
    const a = s.mk();
    const h = a.signRequest({ serviceId: POLICY.service_id, method: 'GET', url: `${BASE}/events` });
    expect((await s.fetchImpl(`${BASE}/events`, { headers: h })).status).toBe(200);
    expect((await (await s.fetchImpl(`${BASE}/events`, { headers: h })).json()).error).toBe('replayed');
  });
});

// ---------------------------------------------------------------- S3 (web adapter; express/fastify in adapters.test.ts)

describe('S3: the fetch adapter caps the body and checks headers first', () => {
  it('413 when Content-Length or the streamed body exceeds maxBodyBytes', async () => {
    const s = setup({ maxBodyBytes: 1000 });
    const a = s.mk();
    await expect(a.fetch(`${BASE}/tickets`, { method: 'POST', body: 'x'.repeat(1001) })).resolves.toMatchObject({ status: 413 });
    // streamed, no Content-Length
    const h = a.signRequest({ serviceId: POLICY.service_id, method: 'POST', url: `${BASE}/tickets`, body: 'y' });
    const stream = new ReadableStream({
      start(c) {
        for (let i = 0; i < 5; i++) c.enqueue(new Uint8Array(400));
        c.close();
      },
    });
    const res = await s.fetchImpl(`${BASE}/tickets`, { method: 'POST', headers: h, body: stream, duplex: 'half' } as RequestInit);
    expect(res.status).toBe(413);
    expect(await res.json()).toMatchObject({ error: 'payload_too_large', max_bytes: 1000 });
    // under the cap works
    expect((await buy(a)).status).toBe(200);
  });

  it('a request without Pentos headers is refused before its body is read', async () => {
    const s = setup();
    let pulled = 0;
    const stream = new ReadableStream({
      pull(c) {
        pulled++;
        c.enqueue(new Uint8Array(1024));
      },
    });
    const res = await s.fetchImpl(`${BASE}/tickets`, { method: 'POST', body: stream, duplex: 'half' } as RequestInit);
    expect(res.status).toBe(401);
    expect(pulled).toBeLessThanOrEqual(1); // at most the stream's own prefetch
  });
});

// ---------------------------------------------------------------- B2

describe('B2: receipts match the chain', () => {
  const epochOf = (t: number) => Math.floor(t / 1000 / 600);

  it('waits for the grace delay after the epoch closes, then posts once', async () => {
    const writer = new FakeWriter();
    const s = setup({ operator: writer });
    const e0 = epochOf(s.now());
    await buy(s.mk());
    s.clock.t = (e0 + 1) * 600_000 + 10_000; // 10 s after close: still in grace
    await s.guard.postClosedEpochs();
    expect(writer.receipts).toHaveLength(0);
    s.clock.t = (e0 + 1) * 600_000 + 31_000;
    await s.guard.postClosedEpochs();
    expect(writer.receipts.map((r) => r.epoch)).toEqual([e0]);
  });

  it('overlapping runs on one instance and runs on two instances post each epoch once', async () => {
    const clock = { t: T0 };
    const store = new MemoryStore(() => clock.t);
    const writer = new FakeWriter();
    const a = setup({ operator: writer, store, clock });
    const b = setup({ operator: writer, store, clock, chain: a.chain });
    await buy(a.mk());
    a.advance(600_000);
    const gate = deferred();
    writer.gate = gate.promise;
    const runs = [a.guard.postClosedEpochs(), a.guard.postClosedEpochs(), b.guard.postClosedEpochs()];
    await new Promise((r) => setTimeout(r, 5));
    writer.gate = undefined;
    gate.resolve();
    await Promise.all(runs);
    expect(writer.receipts).toHaveLength(1);
    await b.guard.postClosedEpochs();
    expect(writer.receipts).toHaveLength(1);
  });

  it('leaves are stored only after a confirmed submit; a failed submit is retried with the same snapshot', async () => {
    const writer = new FakeWriter();
    const s = setup({ operator: writer });
    const a = s.mk();
    const e0 = epochOf(s.now());
    await buy(a);
    s.advance(600_000);
    writer.fail = new Error('rpc timeout');
    await expect(s.guard.postClosedEpochs()).rejects.toThrow(/rpc timeout/);
    expect(await s.guard.proof(e0, DID_A)).toBeNull();
    expect(s.guard.health().receipts).toMatchObject({ state: 'error', error: 'rpc timeout' });
    // usage that lands after the snapshot (it should not, given the grace delay) is not mixed in
    await s.store.account(`pentos:u:${POLICY.service_id}:${e0}`, DID_B, 5, 3600);
    writer.fail = undefined;
    await s.guard.postClosedEpochs();
    expect(writer.receipts).toEqual([expect.objectContaining({ epoch: e0, total_units: 1, humans: 1 })]);
    expect(await s.guard.proof(e0, DID_A)).toMatchObject({ units: 1, root: writer.receipts[0]!.merkle_root });
  });

  it('ReceiptExists: keep local leaves only if the on-chain root matches', async () => {
    const chain = new GatedChain();
    (chain as unknown as { receipt: (s: string, e: number) => Promise<ReceiptView | null> }).receipt = async (_s, e) =>
      chain.receipts.get(String(e)) ?? null;
    const writer = new FakeWriter();
    const s = setup({ operator: writer, chain });
    const e0 = epochOf(s.now());
    await buy(s.mk());
    // another gateway already posted a different root for e0
    writer.onChain.set(e0, 'ff'.repeat(32));
    chain.receipts.set(String(e0), { merkle_root: 'ff'.repeat(32), total_units: 9, humans: 9, posted_at: '0' });
    expect(await s.guard.postReceipt(e0)).toMatchObject({ exists: true, mismatch: true });
    expect(await s.guard.proof(e0, DID_A)).toBeNull();
    expect(s.log.lines.some((l) => l.level === 'error' && /different/.test(l.msg ?? ''))).toBe(true);
    // same root on-chain (our own earlier submit whose answer was lost): leaves kept
    const e1 = e0 + 1;
    s.advance(600_000);
    await buy(s.mk({ did_hash: DID_B }));
    const local = (await s.guard.usage(e1)) as Record<string, string>;
    const { buildReceipt } = await import('../src/receipts');
    const root = buildReceipt(local)!.root;
    writer.onChain.set(e1, root);
    chain.receipts.set(String(e1), { merkle_root: root, total_units: 1, humans: 1, posted_at: '0' });
    expect(await s.guard.postReceipt(e1)).toMatchObject({ exists: true, root });
    expect(await s.guard.proof(e1, DID_B)).toMatchObject({ root });
  });
});

// ---------------------------------------------------------------- B7

describe('B7: a failed boot is retried and background failures show in health()', () => {
  it('boot failure is not cached forever', async () => {
    const chain = new FakeChain();
    const clock = { t: T0 };
    const g = pentosGuard({ policy: POLICY, redis: new MemoryStore(), registry: chain, now: () => clock.t, logger: false });
    guards.push(g);
    chain.down = true;
    await expect(g.ready()).rejects.toThrow(/ECONNREFUSED/);
    expect(g.health()).toMatchObject({ ok: false, serving: false, boot: { state: 'failed', failures: 1 } });
    chain.down = false;
    chain.services.set(POLICY.service_id, { operator: 'me1op', gateway_pubkey: '02' + 'ee'.repeat(32), policy_hash: policyHash(POLICY), url: BASE, verified: true });
    await expect(g.ready()).rejects.toThrow(/ECONNREFUSED/); // inside the 1 s backoff: same answer
    clock.t += 1001;
    await expect(g.ready()).resolves.toBeUndefined();
    expect(g.health()).toMatchObject({ ok: true, serving: true, boot: { state: 'ok', failures: 0 }, policy: { state: 'ok' } });
  });

  it('an operator that cannot start is reported in health() and retried', async () => {
    const s = setup({ operator: { mnemonic: 'abandon '.repeat(11) + 'about' } }); // no chain.rpc: connect fails
    await s.guard.ready();
    await new Promise((r) => setTimeout(r, 5));
    expect(s.guard.health()).toMatchObject({ ok: false, serving: true, operator: { state: 'error', error: expect.stringMatching(/chain.rpc/) } });
  });

  it('an operator key that is not Service.operator is refused at boot (receipts would be Unauthorized)', async () => {
    const chain = new FakeChain();
    chain.services.set(POLICY.service_id, { operator: 'me1someoneelse', gateway_pubkey: '02' + 'ee'.repeat(32), policy_hash: policyHash(POLICY), url: BASE, verified: true });
    const g = pentosGuard({ policy: POLICY, redis: new MemoryStore(), registry: chain, operator: new FakeWriter(), logger: false });
    guards.push(g);
    await g.ready();
    expect(g.health().operator).toMatchObject({ state: 'error', error: expect.stringMatching(/not Service.operator/) });
    await expect(g.postReceipt(1)).rejects.toThrow(/needs an operator/);
  });
});

// ---------------------------------------------------------------- B8

describe('B8: every unposted epoch within the usage TTL is posted', () => {
  it('posts all 10 epochs since the marker, not only the last 6', async () => {
    const writer = new FakeWriter();
    const s = setup({ operator: writer });
    const e0 = epochOf(s.now());
    await s.store.put(`pentos:r:${POLICY.service_id}:last`, String(e0 - 1), 3600);
    const a = s.mk();
    for (let i = 0; i < 10; i++) {
      await buy(a);
      await s.guard.resetQuotas(); // per_human is 2/day: reopen it for the next epoch
      s.advance(600_000);
    }
    await s.guard.postClosedEpochs();
    expect(writer.receipts.map((r) => r.epoch)).toEqual(Array.from({ length: 10 }, (_, i) => e0 + i));
  });

  it('logs a gap when the marker is older than the usage TTL', async () => {
    const writer = new FakeWriter();
    const s = setup({ operator: writer, usageTtlSecs: 3600 });
    await s.store.put(`pentos:r:${POLICY.service_id}:last`, String(epochOf(s.now()) - 100), 3600);
    await s.guard.postClosedEpochs();
    expect(s.log.lines.some((l) => l.level === 'error' && /gap/.test(l.msg ?? ''))).toBe(true);
  });

  function epochOf(t: number) {
    return Math.floor(t / 1000 / 600);
  }
});

// ---------------------------------------------------------------- B9

describe('B9: stalled RPC and stale data fail closed', () => {
  it('a hanging chain read answers 503 within the registry budget', async () => {
    const chain = new GatedChain();
    chain.gate = new Promise(() => {}); // never answers
    const s = setup({ chain, registryBudgetMs: 50 });
    const a = s.mk();
    const t = Date.now();
    expect(await code(a.fetch(`${BASE}/events`))).toBe('registry_unavailable');
    expect(Date.now() - t).toBeLessThan(2000);
  });

  it('a hanging read cannot wedge polling: the poll times out and the next one runs', async () => {
    const chain = new GatedChain();
    const cache = new RegistryCache(chain, { loadTimeoutMs: 30 });
    const pk = '02' + '61'.repeat(32);
    chain.agents.set(pk, view(pk));
    await cache.agent(pk);
    const watcher = new RegistryWatcher(cache, new FakeSource(), { contract: CONTRACT });
    chain.gate = new Promise(() => {});
    expect(await watcher.poll()).toBe(false);
    chain.gate = undefined;
    expect(await watcher.poll()).toBe(true);
  });

  it('CosmWasmChainReader has an HTTP timeout (a node that accepts and never answers)', async () => {
    const server: Server = createServer(() => {}); // accept, never respond
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const port = (server.address() as { port: number }).port;
    try {
      const reader = new CosmWasmChainReader(`http://127.0.0.1:${port}`, 'me1contract', { timeoutMs: 200 });
      const t = Date.now();
      await expect(reader.agent('02' + '00'.repeat(32))).rejects.toThrow();
      expect(Date.now() - t).toBeLessThan(3000);
    } finally {
      server.close();
    }
  });

  it('an agent past its expiry is refused even while its cached view says valid', async () => {
    const s = setup();
    const nowSecs = Math.floor(s.now() / 1000);
    const a = s.mk({ expiry: nowSecs + 5 });
    expect(await code(a.fetch(`${BASE}/events`))).toBe('ok');
    s.advance(6000); // still inside the cache TTL
    expect(await code(a.fetch(`${BASE}/events`))).toBe('expired');
  });

  it("a lapsed binding (principal attested_until) is refused locally", async () => {
    const chain = new GatedChain();
    const nowSecs = Math.floor(T0 / 1000);
    (chain as unknown as { principal: (o: string) => Promise<PrincipalView | null> }).principal = async (owner) => ({
      owner,
      did_hash: DID_A,
      attested_until: nowSecs + 5,
      bound: true,
      revocation_epoch: 0,
      human_daily_cap: '0',
      bond: '0',
      created_at: 0,
      revocations: 0,
      agent_count: 1,
    });
    const s = setup({ chain });
    const a = s.mk();
    expect(await code(a.fetch(`${BASE}/events`))).toBe('ok');
    s.advance(6000);
    expect(await code(a.fetch(`${BASE}/events`))).toBe('principal_unbound');
  });
});

// ---------------------------------------------------------------- M8

describe('M8: structured rejection logs with a request id', () => {
  it('logs every rejection with its code and request id, echoes x-request-id, never logs signatures', async () => {
    const s = setup();
    const res = await s.fetchImpl(`${BASE}/tickets?secret=1`, { method: 'POST', headers: { 'x-request-id': 'abc-123' } });
    expect(res.status).toBe(401);
    expect(res.headers.get('x-request-id')).toBe('abc-123');
    const a = s.mk({ scopes: ['api:read'] });
    const denied = await buy(a).catch((e: { status: number }) => e);
    expect(denied).toMatchObject({ status: 403 });
    const ok = await a.fetch(`${BASE}/events`);
    expect(ok.headers.get('x-request-id')).toMatch(/^[0-9a-f-]{36}$/);
    const rejections = s.log.lines.filter((l) => l.msg === 'pentos request rejected');
    expect(rejections.map((l) => l.obj.code)).toEqual(['missing_headers', 'scope_denied']);
    expect(rejections[0]!.obj).toMatchObject({ req_id: 'abc-123', status: 401, method: 'POST', path: '/tickets' });
    expect(rejections[1]!.obj.req_id).toEqual(expect.any(String));
    const all = JSON.stringify(s.log.lines);
    expect(all).not.toContain('secret=1');
    expect(all).not.toMatch(/[0-9a-f]{128}/); // no signatures
  });

  it('a hostile x-request-id is replaced', async () => {
    const s = setup();
    const res = await s.fetchImpl(`${BASE}/tickets`, { method: 'POST', headers: { 'x-request-id': 'a b<script>"}' } });
    expect(res.headers.get('x-request-id')).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('jsonLogger writes one pino-style JSON line per entry', () => {
    const out: string[] = [];
    const log = jsonLogger({ level: 'info', write: (l) => out.push(l) });
    log.info({ code: 'replayed', req_id: 'r1' }, 'pentos request rejected');
    jsonLogger({ level: 'error', write: (l) => out.push(l) }).warn({}, 'dropped');
    expect(out).toHaveLength(1);
    expect(JSON.parse(out[0]!)).toMatchObject({ level: 30, name: 'pentos', code: 'replayed', req_id: 'r1', msg: 'pentos request rejected' });
  });
});

// ---------------------------------------------------------------- MemoryStore

describe('MemoryStore does not leak', () => {
  it('expired nonces, hashes and strings are swept', async () => {
    let t = 0;
    const m = new MemoryStore(() => t, { sweepEveryMs: 1000 });
    for (let i = 0; i < 500; i++) await m.claimNonce(`n:${i}`, 1);
    await m.account('u:1', 'x', 1, 1);
    await m.put('s:1', 'v', 1);
    expect(m.size()).toBe(502);
    t = 5000;
    await m.claimNonce('n:new', 60); // any write sweeps once per sweepEveryMs
    expect(m.size()).toBe(1);
    expect(m.singleProcess).toBe(true);
  });
});

// ---------------------------------------------------------------- replay window

describe('replay window covers the whole freshness span', () => {
  it('a request signed 60 s ahead cannot be replayed 120 s later', async () => {
    const s = setup();
    const a = s.mk({}, () => s.now() + 60_000);
    const h = a.signRequest({ serviceId: POLICY.service_id, method: 'GET', url: `${BASE}/events` });
    expect((await s.fetchImpl(`${BASE}/events`, { headers: h })).status).toBe(200);
    s.advance(120_000); // ts is now 60 s in the past: still fresh
    const res = await s.fetchImpl(`${BASE}/events`, { headers: h });
    expect((await res.json()).error).toBe('replayed');
  });

  it('refuses a replay TTL shorter than the freshness span', () => {
    expect(() => setup({ replayTtlSecs: 100 })).toThrow(/replayTtlSecs/);
    expect(() => setup({ freshnessSecs: 30, replayTtlSecs: 61 })).not.toThrow();
  });
});

// ---------------------------------------------------------------- quota refunds

describe('quota and usage are charged atomically and refunded on 5xx', () => {
  it('a 5xx from the handler (or a throw) gives the unit back, in quota and in usage', async () => {
    let status = 503;
    const s = setup({ handlerStatus: () => status });
    const a = s.mk();
    expect((await buy(a)).status).toBe(503);
    expect((await a.quota(BASE)).remaining).toBe(2);
    expect(await s.guard.usage(s.guard.currentEpoch())).toEqual({});
    status = 201;
    expect((await buy(a)).status).toBe(201);
    expect((await a.quota(BASE)).remaining).toBe(1);
    expect(await s.guard.usage(s.guard.currentEpoch())).toEqual({ [DID_A]: '1' });
  });

  it('a handler that throws is refunded too', async () => {
    const s = setup();
    const a = s.mk();
    const h = withPentos(async () => {
      throw new Error('boom');
    }, s.guard);
    const f = (async (i: RequestInfo | URL, init?: RequestInit) => h(new Request(i, init), {})) as typeof fetch;
    const b = PentosAgent.fromKey('44'.repeat(32), { fetch: f, now: s.now });
    s.chain.agents.set(b.pubkeyHex, view(b.pubkeyHex));
    await expect(b.fetch(`${BASE}/tickets`, { method: 'POST', body: '{}' })).rejects.toThrow('boom');
    expect((await a.quota(BASE)).remaining).toBe(2);
  });

  it('after the receipt snapshot point, only the quota is refunded (usage stays as posted)', async () => {
    const s = setup();
    const a = s.mk();
    const epoch = s.guard.currentEpoch();
    const g = s.guard;
    const signed = a.signRequest({ serviceId: POLICY.service_id, method: 'POST', url: `${BASE}/tickets`, body: '{}' });
    const out = await g.handle({
      method: 'POST',
      url: '/tickets',
      header: (n) => Object.entries(signed).find(([k]) => k.toLowerCase() === n.toLowerCase())?.[1],
      body: new TextEncoder().encode('{}'),
    });
    expect(out.kind).toBe('next');
    s.clock.t = (epoch + 1) * 600_000 + 20_000; // past epoch end + grace/2
    if (out.kind !== 'next') throw new Error('expected next');
    await g.settle(out.ctx, 500);
    expect(await g.usage(epoch)).toEqual({ [DID_A]: '1' });
    s.clock.t = T0; // back in the human window to read the counter
    expect((await a.quota(BASE)).remaining).toBe(2);
  });
});

// ---------------------------------------------------------------- websocket

describe('websocket source', () => {
  class GatedSource extends CometEventSource {
    gate = deferred();
    disconnected = 0;
    protected override async open() {
      await this.gate.promise;
      return {
        disconnect: () => {
          this.disconnected++;
        },
        status: async () => ({}),
      };
    }
  }

  it('stop() during connect does not leak the socket', async () => {
    const src = new GatedSource('ws://x', CONTRACT, { reconnectMs: 10_000 });
    const ups: number[] = [];
    src.start({ onEvents() {}, onUp: () => ups.push(1), onDown() {} });
    src.stop();
    src.gate.resolve();
    await new Promise((r) => setTimeout(r, 5));
    expect(src.disconnected).toBe(1);
    expect(ups).toHaveLength(0);
  });

  it('a first status that takes longer than the ping timeout still connects (cold start)', async () => {
    class SlowSource extends CometEventSource {
      protected override async open() {
        return {
          disconnect: () => {},
          status: () => new Promise((r) => setTimeout(() => r({}), 60)),
        };
      }
    }
    // ping timeout 20 ms would have failed the old connect; the connect timeout allows 200 ms
    const src = new SlowSource('ws://x', CONTRACT, { reconnectMs: 10_000, pingMs: 10_000, pingTimeoutMs: 20, connectTimeoutMs: 200 });
    const ups: number[] = [];
    src.start({ onEvents() {}, onUp: () => ups.push(1), onDown() {} });
    await new Promise((r) => setTimeout(r, 120));
    src.stop();
    expect(ups).toHaveLength(1);
    expect((new CometEventSource('ws://x', CONTRACT) as unknown as { o: { connectTimeoutMs: number } }).o.connectTimeoutMs).toBeGreaterThanOrEqual(8000);
  });

  it('defaults detect a silent drop within 4 s (2 s ping + 2 s timeout)', () => {
    const src = new CometEventSource('ws://x', CONTRACT) as unknown as { o: { pingMs: number; pingTimeoutMs: number } };
    expect(src.o.pingMs + src.o.pingTimeoutMs).toBeLessThanOrEqual(4000);
  });

  it('a catch-up poll requested while a poll runs is queued, not skipped; a drop polls at once', async () => {
    const chain = new GatedChain();
    const cache = new RegistryCache(chain);
    const pk = '02' + '71'.repeat(32);
    chain.agents.set(pk, view(pk));
    await cache.agent(pk);
    const source = new FakeSource();
    const watcher = new RegistryWatcher(cache, source, { contract: CONTRACT, pollMs: 60_000 });
    watcher.start();
    chain.calls.agent = 0;
    const gate = deferred();
    chain.gate = gate.promise;
    source.h!.onDown('drop'); // polls at once
    await Promise.resolve();
    expect(chain.calls.agent).toBe(1);
    source.h!.onUp(); // catch-up while the first poll is still running
    chain.gate = undefined;
    gate.resolve();
    await watcher.poll();
    expect(chain.calls.agent).toBeGreaterThanOrEqual(2);
    watcher.stop();
  });
});

// ---------------------------------------------------------------- policy_update

describe('on-chain policy changes', () => {
  it('a policy_update to another hash fails closed until it matches again', async () => {
    const source = new FakeSource();
    const s = setup({ watch: source });
    await s.guard.ready();
    source.h!.onUp();
    const a = s.mk();
    expect(await code(a.fetch(`${BASE}/events`))).toBe('ok');
    source.h!.onEvents([ev('wasm-policy_update', { service_id: POLICY.service_id, policy_hash: '00'.repeat(32) })]);
    expect(await code(a.fetch(`${BASE}/events`))).toBe('registry_unavailable');
    expect(s.guard.health()).toMatchObject({ serving: false, policy: { state: 'mismatch', onChain: '00'.repeat(32) } });
    expect(s.log.lines.some((l) => l.level === 'error' && /policy changed on-chain/.test(l.msg ?? ''))).toBe(true);
    // other services' updates are ignored; the right hash restores service
    source.h!.onEvents([ev('wasm-policy_update', { service_id: 'other-svc', policy_hash: s.guard.policyHash })]);
    expect(s.guard.health().policy.state).toBe('mismatch');
    source.h!.onEvents([ev('wasm-policy_update', { service_id: POLICY.service_id, policy_hash: s.guard.policyHash })]);
    expect(await code(a.fetch(`${BASE}/events`))).toBe('ok');
  });

  it('with the boot check on, a policy_update re-reads Service.policy_hash', async () => {
    const chain = new FakeChain();
    const svc = { operator: 'me1op', gateway_pubkey: '02' + 'ee'.repeat(32), policy_hash: policyHash(POLICY), url: BASE, verified: true };
    chain.services.set(POLICY.service_id, svc);
    const source = new FakeSource();
    const g = pentosGuard({ policy: POLICY, redis: new MemoryStore(), registry: chain, contract: CONTRACT, watch: source, logger: false });
    guards.push(g);
    await g.ready();
    chain.services.set(POLICY.service_id, { ...svc, policy_hash: 'ab'.repeat(32) });
    source.h!.onEvents([ev('wasm-policy_update', { service_id: POLICY.service_id })]);
    await g.flush();
    expect(g.health().policy).toMatchObject({ state: 'mismatch', onChain: 'ab'.repeat(32) });
  });
});

// ---------------------------------------------------------------- human usage endpoint

describe('GET /pentos/v1/human/{did_hash}', () => {
  it('is public with cache headers by default, and can be turned off', async () => {
    const on = setup();
    const res = await on.fetchImpl(`${BASE}/pentos/v1/human/${DID_A}`);
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('public, max-age=5');
    expect(res.headers.get('access-control-allow-origin')).toBe('*');
    const disc = await on.fetchImpl(`${BASE}/.well-known/pentos.json`);
    expect(disc.headers.get('cache-control')).toMatch(/max-age=60/);
    const off = setup({ publicHumanUsage: false });
    expect((await off.fetchImpl(`${BASE}/pentos/v1/human/${DID_A}`)).status).toBe(401);
  });
});

// ---------------------------------------------------------------- reports

describe('report evidence and counters', () => {
  it('keeps the last N request lines and counts denials across instances through the store', async () => {
    const clock = { t: T0 };
    const store = new MemoryStore(() => clock.t);
    const writer = new FakeWriter();
    const a = setup({ operator: writer, store, clock, reports: { evidenceLines: 10 } });
    const b = setup({ operator: writer, store, clock, chain: a.chain, reports: { evidenceLines: 10 } });
    const agent = a.mk({ scopes: ['api:read'] });
    // two denials through instance A, the third through instance B
    for (let i = 0; i < 2; i++) await buy(agent).catch(() => {});
    await a.guard.flush();
    const h = agent.signRequest({ serviceId: POLICY.service_id, method: 'POST', url: `${BASE}/tickets`, body: '{}' });
    expect((await b.fetchImpl(`${BASE}/tickets`, { method: 'POST', headers: h, body: '{}' })).status).toBe(403);
    await b.guard.flush();
    expect(writer.reports).toHaveLength(1);
    const ev = JSON.parse((await b.guard.evidence(writer.reports[0]!.evidence_hash))!);
    expect(ev.evidence.lines).toHaveLength(3);
    expect(ev.evidence.lines[0]).toMatchObject({ method: 'POST', path: '/tickets', scope: 'tickets:buy', req_id: expect.any(String) });
    expect(JSON.stringify(ev)).not.toMatch(/[0-9a-f]{128}/);
    // the cooldown is shared too
    for (let i = 0; i < 3; i++) await buy(agent).catch(() => {});
    await a.guard.flush();
    expect(writer.reports).toHaveLength(1);
  });
});

