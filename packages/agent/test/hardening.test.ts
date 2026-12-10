import { describe, expect, it, vi } from 'vitest';
import { payPayload, verifyPayload, type AgentView, type ServiceView } from '@pentos/shared';
import { PentosAgent, PentosError, ServiceVerificationError } from '../src/index';

const h = vi.hoisted(() => ({ connects: [] as string[], queries: [] as object[], disconnects: 0 }));
vi.mock('@pentos/shared', async (orig) => ({
  ...(await orig<typeof import('@pentos/shared')>()),
  cometClient: async (rpc: string) => ({ rpc }),
}));
vi.mock('@cosmjs/cosmwasm-stargate', () => ({
  CosmWasmClient: {
    create: async ({ rpc }: { rpc: string }) => {
      h.connects.push(rpc);
      return {
        queryContractSmart: async (_c: string, msg: Record<string, any>) => {
          h.queries.push(msg);
          if (msg.agent) return { nonce: 4, owner: 'me1owner' };
          if (msg.service) return msg.service.service_id === 'svc' ? { url: 'https://svc.test/base', operator: 'me1op' } : null;
          throw new Error('unknown query');
        },
        disconnect: () => {
          h.disconnects++;
        },
      };
    },
  },
}));

const SK = '11'.repeat(32);
const CHAIN_ID = 'pentos-devnet-1';
const CONTRACT = 'me1contract';

/** A host serving a discovery document that claims `claimed` as its service id. */
function host(claimed: string) {
  const sent: string[] = [];
  const f = (async (input: URL | string) => {
    const u = String(input);
    sent.push(u);
    if (u.endsWith('/.well-known/pentos.json')) return Response.json({ pentos: '1', service_id: claimed });
    return new Response('ok');
  }) as unknown as typeof fetch;
  return { f, sent };
}

function registry(entries: Record<string, string>) {
  const calls: string[] = [];
  const queryService = async (id: string): Promise<ServiceView | null> => {
    calls.push(id);
    const url = entries[id];
    return url ? { url, operator: 'me1op', gateway_pubkey: '02', policy_hash: 'h', verified: true } : null;
  };
  return { queryService, calls };
}

describe('service verification (audit S9)', () => {
  it('refuses to sign for a service id registered at another origin, and sends nothing', async () => {
    const { f, sent } = host('ticketdrop');
    const { queryService } = registry({ ticketdrop: 'https://ticketdrop.example' });
    const a = PentosAgent.fromKey(SK, { fetch: f, queryService });
    const e = await a.fetch('https://evil.test/tickets', { method: 'POST', body: '{}' }).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(ServiceVerificationError);
    expect(e).toMatchObject({ code: 'service_origin_mismatch' });
    expect(sent).toEqual(['https://evil.test/.well-known/pentos.json']);
    // an explicit serviceId is checked too
    await expect(a.fetch('https://evil.test/x', { serviceId: 'ticketdrop' })).rejects.toMatchObject({ code: 'service_origin_mismatch' });
  });

  it('refuses unregistered service ids', async () => {
    const { f } = host('made-up');
    const a = PentosAgent.fromKey(SK, { fetch: f, queryService: registry({}).queryService });
    await expect(a.fetch('https://x.test/a')).rejects.toMatchObject({ name: 'ServiceVerificationError', code: 'service_not_registered' });
  });

  it('passes when the registered url has the same origin (any path), and caches the result', async () => {
    const { f, sent } = host('svc');
    const reg = registry({ svc: 'https://x.test/api/' });
    const a = PentosAgent.fromKey(SK, { fetch: f, queryService: reg.queryService });
    await a.fetch('https://x.test/a');
    await a.fetch('https://x.test/b');
    await a.quota('https://x.test').catch(() => undefined); // no quota headers here; verified from the cache
    expect(reg.calls).toEqual(['svc']);
    expect(sent.filter((u) => !u.includes('.well-known'))).toHaveLength(3);
  });

  it('does not cache failures, so a later registration is picked up', async () => {
    const { f } = host('svc');
    const entries: Record<string, string> = {};
    const a = PentosAgent.fromKey(SK, { fetch: f, queryService: registry(entries).queryService });
    await expect(a.fetch('https://x.test/a')).rejects.toBeInstanceOf(ServiceVerificationError);
    entries.svc = 'https://x.test';
    await a.fetch('https://x.test/a');
  });

  it('verifyService: false skips the check; true without a chain reader is an error', async () => {
    const { f } = host('anything');
    await PentosAgent.fromKey(SK, { fetch: f, verifyService: false, queryService: registry({}).queryService }).fetch('https://x.test/a');
    await expect(PentosAgent.fromKey(SK, { fetch: f, verifyService: true }).fetch('https://x.test/a')).rejects.toMatchObject({
      code: 'no_chain_reader',
    });
    // no reader and no explicit choice: nothing to check against (documented)
    await PentosAgent.fromKey(SK, { fetch: f }).fetch('https://x.test/a');
  });

  it('with rpc + contract, verifies through the contract Service query by default', async () => {
    const { f } = host('svc');
    const a = PentosAgent.fromKey(SK, { fetch: f, rpc: 'http://rpc.test', contract: CONTRACT });
    await a.fetch('https://svc.test/x');
    await expect(a.fetch('https://other.test/x')).rejects.toMatchObject({ code: 'service_origin_mismatch' });
    expect(h.queries).toContainEqual({ service: { service_id: 'svc' } });
    await a.close();
  });
});

describe('chain client reuse', () => {
  it('status() reuses one lazily created client; close() disconnects it', async () => {
    h.connects.length = 0;
    h.disconnects = 0;
    const a = PentosAgent.fromKey(SK, { rpc: 'http://rpc.test', contract: CONTRACT });
    expect(h.connects).toHaveLength(0);
    await Promise.all([a.status(), a.status()]);
    await a.status();
    expect(h.connects).toEqual(['http://rpc.test']);
    await a.close();
    expect(h.disconnects).toBe(1);
    await a.status(); // reconnects on demand
    expect(h.connects).toHaveLength(2);
    await a.close();
  });
});

/** A relayer in front of a chain that accepts only nonce = last + 1, answering after a delay. */
function relayer(base = 'https://relayer.test') {
  const chain = { nonce: 0 };
  const urls: string[] = [];
  const nonces: number[] = [];
  let statusCalls = 0;
  const f = (async (input: URL | string, init?: RequestInit) => {
    urls.push(String(input));
    const b = JSON.parse(String(init!.body)) as { agent_pubkey: string; to: string; amount: string; nonce: number; expiry: number; sig: string };
    const payload = payPayload({ chainId: CHAIN_ID, contract: CONTRACT, agentPubkey: b.agent_pubkey, to: b.to, amount: b.amount, nonce: b.nonce, expiry: b.expiry });
    if (!verifyPayload(b.agent_pubkey, payload, b.sig)) return Response.json({ reason: 'InvalidSignature' }, { status: 400 });
    await new Promise((r) => setTimeout(r, 5));
    if (b.amount === '999') return Response.json({ reason: 'HumanCapExceeded' }, { status: 400 });
    if (b.nonce !== chain.nonce + 1) return Response.json({ reason: 'BadNonce' }, { status: 400 });
    chain.nonce = b.nonce;
    nonces.push(b.nonce);
    return Response.json({ tx_hash: 'AB'.repeat(32), height: 10 + b.nonce });
  }) as unknown as typeof fetch;
  const agent = PentosAgent.fromKey(SK, {
    fetch: f,
    relayerUrl: base,
    chainId: CHAIN_ID,
    contract: CONTRACT,
    queryAgent: async () => {
      statusCalls++;
      return { nonce: chain.nonce } as AgentView;
    },
  });
  return { agent, chain, urls, nonces, statusCalls: () => statusCalls };
}

describe('pay (audit B10)', () => {
  it('concurrent pays on one instance all land, in nonce order', async () => {
    const r = relayer();
    const rs = await Promise.all(Array.from({ length: 6 }, () => r.agent.pay({ to: 'me1merchant', amount: '1000' })));
    expect(rs).toHaveLength(6);
    expect(r.nonces).toEqual([1, 2, 3, 4, 5, 6]);
    // one chain read, then the local counter
    expect(r.statusCalls()).toBe(1);
  });

  it('a failed pay does not wedge the others', async () => {
    const r = relayer();
    r.chain.nonce = 0;
    const first = r.agent.pay({ to: 'me1merchant', amount: '1000' });
    const bad = r.agent.pay({ to: 'me1merchant', amount: '999' }).catch((e: unknown) => e);
    const last = r.agent.pay({ to: 'me1merchant', amount: '1000' });
    await first;
    expect(await bad).toMatchObject({ status: 400, code: 'HumanCapExceeded' });
    await last;
    expect(r.nonces).toEqual([1, 2]);
  });

  it('resyncs from the chain on BadNonce (the key was used elsewhere)', async () => {
    const r = relayer();
    await r.agent.pay({ to: 'me1merchant', amount: '1000' });
    r.chain.nonce = 5; // another process paid with this key
    const res = await r.agent.pay({ to: 'me1merchant', amount: '1000' });
    expect(res.height).toBe(16);
    expect(r.nonces).toEqual([1, 6]);
    expect(r.statusCalls()).toBe(2);
  });

  it('gives up after one retry with a PentosError', async () => {
    let n = 0;
    const a = PentosAgent.fromKey(SK, {
      fetch: (async () => Response.json({ reason: 'BadNonce' }, { status: 400 })) as unknown as typeof fetch,
      relayerUrl: 'https://relayer.test',
      chainId: CHAIN_ID,
      contract: CONTRACT,
      queryAgent: async () => ({ nonce: n++ }) as AgentView,
    });
    await expect(a.pay({ to: 'me1merchant', amount: '1000' })).rejects.toBeInstanceOf(PentosError);
    expect(n).toBe(2);
  });

  it('keeps the relayer base path', async () => {
    for (const base of ['https://gw.test/relayer', 'https://gw.test/relayer/']) {
      const r = relayer(base);
      await r.agent.pay({ to: 'me1merchant', amount: '1000' });
      expect(r.urls).toEqual(['https://gw.test/relayer/v1/pay']);
    }
    const r = relayer('https://relayer.test');
    await r.agent.pay({ to: 'me1merchant', amount: '1000' });
    expect(r.urls).toEqual(['https://relayer.test/v1/pay']);
  });
});
