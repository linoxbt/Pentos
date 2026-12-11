import { afterEach, describe, expect, it } from 'vitest';
import { MerkleTree } from 'merkletreejs';
import { sha256 } from '@noble/hashes/sha2.js';
import { PentosAgent } from '@pentos/agent';
import { leafHashHex, sha256Hex, type Policy } from '@pentos/shared';
import {
  applyEvents,
  buildReceipt,
  MemoryStore,
  pentosGuard,
  proofFor,
  RegistryCache,
  verifyProof,
  withPentos,
  type ChainEvent,
  type ChainWriter,
  type EventHandlers,
  type EventSource,
  type PentosGuard,
  type ReceiptMsg,
  type ReportMsg,
} from '../src/index';
import { DID_A, DID_B, FakeChain, POLICY, view } from './helpers';

const CONTRACT = 'me1pentoscontract';
const BASE = 'http://svc.test';
const ev = (type: string, attrs: Record<string, string>, contract = CONTRACT): ChainEvent => ({
  type,
  attributes: Object.entries({ _contract_address: contract, ...attrs }).map(([key, value]) => ({ key, value })),
});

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
  exists = false;
  async submitReceipt(m: ReceiptMsg) {
    if (this.exists) throw new Error('failed to execute message; message index: 0: ReceiptExists');
    this.receipts.push(m);
    return { txHash: 'R' + this.receipts.length };
  }
  async report(m: ReportMsg) {
    this.reports.push(m);
    return { txHash: 'P' + this.reports.length, id: this.reports.length, counted: false };
  }
}

const guards: PentosGuard[] = [];
afterEach(async () => {
  for (const g of guards.splice(0)) await g.close();
});

function setup(o: { policy?: Policy; watch?: boolean; writer?: ChainWriter; t0?: number; watchOptions?: object } = {}) {
  const chain = new FakeChain();
  let t = o.t0 ?? 1_764_245_000_000;
  const now = () => t;
  const source = new FakeSource();
  const store = new MemoryStore(now);
  const registry = new RegistryCache(chain, { now });
  const guard = pentosGuard({
    policy: o.policy ?? { ...POLICY, min_reputation: 0 },
    redis: store,
    registry,
    now,
    contract: CONTRACT,
    unsafeSkipBootCheck: true,
    watch: o.watch === false ? false : source,
    watchOptions: o.watchOptions,
    operator: o.writer,
    receipts: { epochSecs: 600, auto: false },
  });
  guards.push(guard);
  const handler = withPentos(async () => Response.json({ ok: true }), guard);
  const fetchImpl = (async (i: RequestInfo | URL, init?: RequestInit) => handler(new Request(i, init), {})) as typeof fetch;
  const mk = (over: Parameters<typeof view>[1] = {}) => {
    const { agent } = PentosAgent.generate({ fetch: fetchImpl, now });
    chain.agents.set(agent.pubkeyHex, view(agent.pubkeyHex, over));
    return agent;
  };
  return { chain, guard, registry, source, store, mk, fetchImpl, now, advance: (ms: number) => (t += ms) };
}

const code = (p: Promise<unknown>) => p.then(() => 'ok', (e: { code?: string }) => e.code ?? String(e));
const buy = (a: PentosAgent) => a.fetch(`${BASE}/tickets`, { method: 'POST', body: '{}' });

describe('event-driven eviction (spec 11.5)', () => {
  it('maps wasm events to evictions and ignores other contracts', () => {
    const chain = new FakeChain();
    const cache = new RegistryCache(chain);
    const pk = '02' + '33'.repeat(32);
    cache.put(pk, view(pk));
    expect(applyEvents(cache, CONTRACT, [ev('wasm-revoke_all', { owner: 'me1ownera' }, 'me1othercontract')])).toBe(0);
    expect(applyEvents(cache, CONTRACT, [ev('wasm-pay', { owner: 'me1ownera' })])).toBe(0);
    expect(
      applyEvents(cache, CONTRACT, [
        ev('wasm-revoke_all', { owner: 'me1ownera', new_epoch: '1' }),
        ev('wasm-agent_revoke', { owner: 'me1ownera', agent: pk }),
        ev('wasm-agent_update', { owner: 'me1ownera', agent: pk }),
        ev('wasm-agent_register', { owner: 'me1ownera', agent: pk }),
        ev('wasm-principal_bind', { owner: 'me1ownera' }),
        ev('wasm-principal_refresh', { owner: 'me1ownera' }),
        ev('wasm-report', { owner: 'me1ownera' }),
        ev('wasm-principal_detach', { owner: 'me1ownera' }),
        ev('wasm-principal_unbind', { owner: 'me1ownera' }),
      ]),
    ).toBe(9);
  });

  it('a detached or unbound principal loses its cached agents at once', async () => {
    for (const kind of ['wasm-principal_detach', 'wasm-principal_unbind']) {
      const chain = new FakeChain();
      const cache = new RegistryCache(chain);
      const pk = '02' + '44'.repeat(32);
      cache.put(pk, view(pk, { label: 'cached' }));
      chain.agents.set(pk, view(pk, { label: 'on-chain' }));
      expect((await cache.agent(pk))?.label).toBe('cached');
      applyEvents(cache, CONTRACT, [ev(kind, { owner: view(pk).owner })]);
      expect((await cache.agent(pk))?.label).toBe('on-chain');
    }
  });

  it('a RevokeAll event refuses the next request at once, without waiting for the 30 s TTL', async () => {
    const s = setup();
    await s.guard.ready();
    s.source.h!.onUp();
    const a = s.mk();
    const b = s.mk();
    expect(await code(a.fetch(`${BASE}/events`))).toBe('ok');
    expect(await code(b.fetch(`${BASE}/events`))).toBe('ok');
    for (const x of [a, b]) s.chain.agents.set(x.pubkeyHex, view(x.pubkeyHex, { valid: false, reason: 'epoch' }));
    expect(await code(a.fetch(`${BASE}/events`))).toBe('ok'); // still cached, no event yet
    s.source.h!.onEvents([ev('wasm-revoke_all', { owner: 'me1ownera', new_epoch: '1' })]);
    expect(await code(a.fetch(`${BASE}/events`))).toBe('epoch');
    expect(await code(b.fetch(`${BASE}/events`))).toBe('epoch');
  });

  it('a newly registered agent works immediately even if it was cached as unknown', async () => {
    const s = setup();
    await s.guard.ready();
    s.source.h!.onUp();
    const { agent } = PentosAgent.generate({ fetch: s.fetchImpl, now: s.now });
    expect(await code(agent.fetch(`${BASE}/events`))).toBe('unknown_agent');
    s.chain.agents.set(agent.pubkeyHex, view(agent.pubkeyHex));
    s.source.h!.onEvents([ev('wasm-agent_register', { owner: 'me1ownera', agent: agent.pubkeyHex })]);
    expect(await code(agent.fetch(`${BASE}/events`))).toBe('ok');
  });
});

describe('polling fallback and fail closed', () => {
  it('while the websocket is down, active agents are re-read every poll', async () => {
    const s = setup({ t0: Date.now(), watchOptions: { pollMs: 30 } });
    s.advance(0);
    await s.guard.ready();
    s.source.h!.onUp();
    const a = s.mk();
    expect(await code(a.fetch(`${BASE}/events`))).toBe('ok');
    s.source.h!.onDown('test');
    s.chain.agents.set(a.pubkeyHex, view(a.pubkeyHex, { valid: false, reason: 'revoked' }));
    await new Promise((r) => setTimeout(r, 120));
    expect(await code(a.fetch(`${BASE}/events`))).toBe('revoked');
    expect(s.guard.watcher!.websocketUp).toBe(false);
  });

  it('fails closed with 503 after 30 s with neither websocket nor polling, and recovers', async () => {
    const s = setup();
    await s.guard.ready();
    s.source.h!.onUp();
    const a = s.mk();
    expect(await code(a.fetch(`${BASE}/events`))).toBe('ok');
    s.chain.down = true; // chain unreachable, then the websocket drops (which polls at once)
    s.source.h!.onDown('test');
    s.advance(29_000);
    expect(await s.guard.watcher!.poll()).toBe(false);
    expect(await code(a.fetch(`${BASE}/events`))).toBe('ok'); // within 30 s, cache still trusted
    s.advance(2_000);
    expect(await code(a.fetch(`${BASE}/events`))).toBe('registry_unavailable');
    s.chain.down = false;
    expect(await s.guard.watcher!.poll()).toBe(true);
    expect(await code(a.fetch(`${BASE}/events`))).toBe('ok');
    s.chain.down = true;
    s.advance(40_000);
    s.source.h!.onUp();
    expect(s.guard.watcher!.healthy()).toBe(true);
  });

  it('after an idle pause with no polls (a frozen serverless instance), the next request re-checks the chain instead of refusing', async () => {
    const s = setup();
    await s.guard.ready();
    s.source.h!.onUp();
    const a = s.mk();
    const b = s.mk();
    expect(await code(a.fetch(`${BASE}/events`))).toBe('ok');
    expect(await code(b.fetch(`${BASE}/events`))).toBe('ok');
    s.source.h!.onDown('frozen'); // the socket died while the instance was frozen
    await s.guard.watcher!.poll(); // let the poll a drop starts finish before the clock jumps
    s.advance(5 * 60_000); // nothing polled for 5 minutes
    expect(s.guard.watcher!.healthy()).toBe(false);
    // b was revoked while the instance slept; the recovery poll must see it
    s.chain.agents.set(b.pubkeyHex, view(b.pubkeyHex, { valid: false, reason: 'revoked' }));
    expect(await code(a.fetch(`${BASE}/events`))).toBe('ok');
    expect(s.guard.watcher!.healthy()).toBe(true);
    expect(await code(b.fetch(`${BASE}/events`))).toBe('revoked');
  });

  it('after an idle pause, still fails closed when the chain is really unreachable', async () => {
    const s = setup();
    await s.guard.ready();
    s.source.h!.onUp();
    const a = s.mk();
    expect(await code(a.fetch(`${BASE}/events`))).toBe('ok');
    s.source.h!.onDown('frozen');
    await s.guard.watcher!.poll();
    s.chain.down = true;
    s.advance(5 * 60_000);
    expect(s.guard.watcher!.healthy()).toBe(false);
    expect(await code(a.fetch(`${BASE}/events`))).toBe('registry_unavailable');
  });
});

describe('Merkle receipts (spec 11.6)', () => {
  const dids = Array.from({ length: 9 }, (_, i) => sha256Hex(`did-${i}`));

  it('leaves are sorted by did_hash, use the shared leaf hash, and empty epochs are skipped', () => {
    expect(buildReceipt({})).toBeNull();
    expect(buildReceipt({ [DID_A]: '0' })).toBeNull();
    const r = buildReceipt({ [DID_B]: '3', [DID_A]: '2' })!;
    expect(r.leaves.map((l) => l.did_hash)).toEqual([DID_A, DID_B]);
    expect(r.leaves[0]!.leaf).toBe(leafHashHex(DID_A, 2));
    expect(r).toMatchObject({ totalUnits: 5, humans: 2 });
  });

  it.each([1, 2, 3, 4, 5, 8, 9])('every proof verifies for %i humans, and tampering fails', (n) => {
    const usage = Object.fromEntries(dids.slice(0, n).map((d, i) => [d, String(i + 1)]));
    const r = buildReceipt(usage)!;
    // root matches an independent merkletreejs build
    const t = new MerkleTree(r.leaves.map((l) => Buffer.from(l.leaf, 'hex')), (d: Buffer) => Buffer.from(sha256(d)), { sortPairs: true });
    expect(r.root).toBe(t.getRoot().toString('hex'));
    for (const d of dids.slice(0, n)) {
      const p = proofFor(r.leaves, 7, d)!;
      expect(verifyProof(p.leaf, p.proof, r.root)).toBe(true);
      expect(verifyProof(leafHashHex(d, p.units + 1), p.proof, r.root)).toBe(false);
    }
    expect(proofFor(r.leaves, 7, sha256Hex('nobody'))).toBeNull();
  });

  it('postReceipt submits the root, stores leaves, serves proofs; tolerates ReceiptExists', async () => {
    const writer = new FakeWriter();
    const s = setup({ writer, watch: false });
    const a = s.mk();
    const b = s.mk({ did_hash: DID_B });
    await buy(a);
    await buy(b);
    await buy(b);
    const epoch = s.guard.currentEpoch();
    expect(await s.guard.postReceipt(epoch - 1)).toBeNull(); // no usage: skipped
    const r = (await s.guard.postReceipt(epoch))!;
    expect(writer.receipts).toEqual([{ service_id: POLICY.service_id, epoch, merkle_root: r.root, total_units: 3, humans: 2 }]);
    const res = await s.fetchImpl(`${BASE}/pentos/v1/proof/${epoch}/${DID_B}`);
    expect(res.status).toBe(200);
    const p = await res.json();
    expect(p).toMatchObject({ epoch, did_hash: DID_B, units: 2, root: r.root, leaf: leafHashHex(DID_B, 2) });
    expect(verifyProof(p.leaf, p.proof, r.root)).toBe(true);
    expect((await s.fetchImpl(`${BASE}/pentos/v1/proof/${epoch - 1}/${DID_B}`)).status).toBe(404);
    writer.exists = true;
    expect(await s.guard.postReceipt(epoch)).toMatchObject({ root: r.root });
  });

  it('proofs reuse the built tree per epoch, and a failing store is 503, not 404', async () => {
    const writer = new FakeWriter();
    const s = setup({ writer, watch: false });
    await buy(s.mk());
    await buy(s.mk({ did_hash: DID_B }));
    const epoch = s.guard.currentEpoch();
    const r = (await s.guard.postReceipt(epoch))!;
    const realGet = s.store.get.bind(s.store);
    let reads = 0;
    s.store.get = async (k: string) => {
      if (k.startsWith('pentos:l:')) reads++;
      return realGet(k);
    };
    for (let i = 0; i < 5; i++) {
      const res = await s.fetchImpl(`${BASE}/pentos/v1/proof/${epoch}/${DID_B}`);
      expect(res.status).toBe(200);
      expect((await res.json()).root).toBe(r.root);
    }
    expect(reads).toBe(1);
    // a second instance on the same store answers from the kept proofs: no tree, no leaves
    await new Promise((r) => setTimeout(r, 20)); // proofs are written in the background
    const other = pentosGuard({
      policy: { ...POLICY, min_reputation: 0 },
      redis: s.store,
      registry: new RegistryCache(s.chain, { now: s.now }),
      now: s.now,
      contract: CONTRACT,
      unsafeSkipBootCheck: true,
      watch: false,
      logger: false,
      receipts: { epochSecs: 600, auto: false },
    });
    guards.push(other);
    reads = 0;
    expect((await other.proof(epoch, DID_B))?.root).toBe(r.root);
    expect(await other.proof(epoch, 'f'.repeat(64))).toBeNull(); // not in the epoch: 404, still no rebuild
    expect(reads).toBe(0);
    s.store.get = async () => {
      throw new Error('redis down');
    };
    const down = await s.fetchImpl(`${BASE}/pentos/v1/proof/${epoch + 5}/${DID_B}`);
    expect(down.status).toBe(503);
    expect(await down.json()).toMatchObject({ error: 'store_unavailable' });
  });

  it('postClosedEpochs posts each closed epoch once', async () => {
    const writer = new FakeWriter();
    const s = setup({ writer, watch: false });
    const a = s.mk();
    await buy(a);
    const e0 = s.guard.currentEpoch();
    await s.guard.postClosedEpochs(); // e0 still open
    expect(writer.receipts).toHaveLength(0);
    s.advance(600_000);
    await buy(s.mk({ did_hash: DID_B }));
    await s.guard.postClosedEpochs();
    await s.guard.postClosedEpochs();
    expect(writer.receipts.map((r) => r.epoch)).toEqual([e0]);
    s.advance(600_000);
    await s.guard.postClosedEpochs();
    expect(writer.receipts.map((r) => r.epoch)).toEqual([e0, e0 + 1]);
  });
});

describe('reports (spec 11.7)', () => {
  it('3 scope_denied from one agent within 60 s fire one report with a recomputable evidence hash', async () => {
    const writer = new FakeWriter();
    const s = setup({ writer, watch: false });
    const a = s.mk({ scopes: ['api:read'] });
    for (let i = 0; i < 2; i++) expect(await code(buy(a))).toBe('scope_denied');
    await s.guard.flush();
    expect(writer.reports).toHaveLength(0);
    s.advance(10_000);
    expect(await code(buy(a))).toBe('scope_denied');
    await s.guard.flush();
    expect(writer.reports).toHaveLength(1);
    const r = writer.reports[0]!;
    expect(r).toMatchObject({ service_id: POLICY.service_id, agent_pubkey: a.pubkeyHex });
    const json = (await s.guard.evidence(r.evidence_hash))!;
    expect(sha256Hex(json)).toBe(r.evidence_hash);
    expect(JSON.parse(json)).toMatchObject({ reason: 'scope_denied', agent: a.pubkeyHex, evidence: { times: expect.any(Array) } });
    // cooldown: more denials do not spam reports
    for (let i = 0; i < 3; i++) await buy(a).catch(() => {});
    await s.guard.flush();
    expect(writer.reports).toHaveLength(1);
  });

  it('denials spread over more than 60 s do not fire', async () => {
    const writer = new FakeWriter();
    const s = setup({ writer, watch: false });
    const a = s.mk({ scopes: ['api:read'] });
    for (let i = 0; i < 3; i++) {
      await buy(a).catch(() => {});
      s.advance(31_000);
    }
    await s.guard.flush();
    expect(writer.reports).toHaveLength(0);
  });

  it('report() can be called directly', async () => {
    const writer = new FakeWriter();
    const s = setup({ writer, watch: false });
    const pk = '02' + '44'.repeat(32);
    const r = await s.guard.report({ agent: pk, reason: 'abuse', evidence: { lines: ['x'] } });
    expect(r.evidenceHash).toMatch(/^[0-9a-f]{64}$/);
    expect(writer.reports[0]).toEqual({ service_id: POLICY.service_id, agent_pubkey: pk, evidence_hash: r.evidenceHash });
  });
});
