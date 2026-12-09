import { afterEach, describe, expect, it } from 'vitest';
import { PentosAgent, PentosError } from '@pentos/agent';
import { payPayload, signPayload, generateKey } from '@pentos/shared';
import { Relayer, RelayError, type PayIntent, type RelayerOptions } from '../src/relay';
import { buildServer } from '../src/server';
import { FakePayChain } from './fake';

const CHAIN_ID = 'pentos-devnet-1';
const CONTRACT = 'me1nc5tatafv6eyq7llkr2gv50ff9e22mnf70qgjlv737ktmt4eswrq56km49';
const MERCHANT = 'me18tpd7kaxwc327s0lyretk9hegvduhg8zv26kmx';

const chains: FakePayChain[] = [];
afterEach(() => chains.splice(0).forEach((c) => c.stop()));

function setup(opts: Partial<Omit<RelayerOptions, 'chain'>> & { blockMs?: number } = {}) {
  const { blockMs, ...rest } = opts;
  const chain = new FakePayChain(blockMs);
  chains.push(chain);
  const relayer = new Relayer({
    chain,
    chainId: CHAIN_ID,
    contract: CONTRACT,
    prefix: 'me',
    gasPrice: '0.02umec',
    txTimeoutMs: 2000,
    ...rest,
  });
  return { chain, relayer };
}

function intent(sk: string, over: Partial<PayIntent> & { nonce: number }): PayIntent {
  const agent = PentosAgent.fromKey(sk);
  const base = {
    agent_pubkey: agent.pubkeyHex,
    to: MERCHANT,
    amount: '10000',
    expiry: Math.floor(Date.now() / 1000) + 120,
    ...over,
  };
  const sig = signPayload(
    sk,
    payPayload({ chainId: CHAIN_ID, contract: CONTRACT, agentPubkey: base.agent_pubkey, to: base.to, amount: base.amount, nonce: base.nonce, expiry: base.expiry }),
  );
  return { ...base, sig, ...('sig' in over ? { sig: over.sig! } : {}) };
}

async function refusal(p: Promise<unknown>): Promise<RelayError> {
  const e = await p.then(() => undefined, (x: unknown) => x);
  expect(e).toBeInstanceOf(RelayError);
  return e as RelayError;
}

function fund(chain: FakePayChain, human: string, cap: bigint, vault = 1_000_000n) {
  chain.humanCap.set(human, cap);
  chain.vault.set(human, vault);
}

describe('shape checks (spec 10 step 1)', () => {
  const { privateKeyHex: sk } = generateKey();
  it.each([
    ['agent_pubkey', { agent_pubkey: '04' + 'ab'.repeat(32) }],
    ['to', { to: 'cosmos18tpd7kaxwc327s0lyretk9hegvduhg8zv26kmx' }],
    ['to', { to: 'me1notbech32' }],
    ['to', { to: MERCHANT.toUpperCase() }],
    ['amount', { amount: '0' }],
    ['amount', { amount: '-5' }],
    ['amount', { amount: '01' }],
    ['amount', { amount: '1'.repeat(40) }],
    ['nonce', { nonce: 0 }],
    ['sig', { sig: 'xyz' }],
  ])('rejects bad %s', async (field, over) => {
    const { relayer, chain } = setup();
    const e = await refusal(relayer.pay({ ...intent(sk, { nonce: 1 }), ...over }));
    expect(e.status).toBe(400);
    expect(e.body()).toEqual({ reason: 'invalid_intent', field });
    expect(chain.sent).toHaveLength(0);
  });

  it('rejects expired intents and bad signatures before spending gas', async () => {
    const { relayer, chain } = setup();
    const exp = await refusal(relayer.pay(intent(sk, { nonce: 1, expiry: Math.floor(Date.now() / 1000) - 1 })));
    expect(exp.reason).toBe('IntentExpired');
    const good = intent(sk, { nonce: 1 });
    const bad = await refusal(relayer.pay({ ...good, amount: '20000' }));
    expect(bad).toMatchObject({ status: 400, reason: 'InvalidSignature' });
    expect(chain.sent).toHaveLength(0);
  });
});

describe('simulate and broadcast', () => {
  it('pays, with fee = ceil(gas x 1.5) x 0.02', async () => {
    const { relayer, chain } = setup();
    const { privateKeyHex: sk, pubkeyHex } = generateKey();
    chain.addAgent(pubkeyHex, 'h1');
    fund(chain, 'h1', 100_000n);
    const r = await relayer.pay(intent(sk, { nonce: 1 }));
    expect(r).toMatchObject({ tx_hash: expect.stringMatching(/^[0-9A-F]{64}$/), gas_used: 140_000 });
    expect(chain.sent[0]!.fee).toEqual({ amount: [{ denom: 'umec', amount: '4500' }], gas: '225000' });
    expect(chain.nonces.get(pubkeyHex)).toBe(1);
  });

  it('returns the parsed contract error from simulation (no broadcast)', async () => {
    const { relayer, chain } = setup();
    const { privateKeyHex: sk, pubkeyHex } = generateKey();
    chain.addAgent(pubkeyHex, 'h1');
    fund(chain, 'h1', 100_000n);
    const e = await refusal(relayer.pay(intent(sk, { nonce: 2 })));
    expect(e).toMatchObject({ status: 400, reason: 'BadNonce' });
    expect(e.extra.detail).toMatch(/BadNonce/);
    expect(chain.sent).toHaveLength(0);
  });

  it('502 chain_unavailable when the node cannot be reached', async () => {
    const { relayer, chain } = setup();
    const { privateKeyHex: sk, pubkeyHex } = generateKey();
    chain.addAgent(pubkeyHex, 'h1');
    chain.down = true;
    expect(await refusal(relayer.pay(intent(sk, { nonce: 1 })))).toMatchObject({ status: 502, reason: 'chain_unavailable' });
  });

  it('recovers from an account sequence mismatch once', async () => {
    const { relayer, chain } = setup();
    const { privateKeyHex: sk, pubkeyHex } = generateKey();
    chain.addAgent(pubkeyHex, 'h1');
    fund(chain, 'h1', 100_000n);
    await relayer.pay(intent(sk, { nonce: 1 }));
    chain.externalTx(); // someone else used the relayer key
    await relayer.pay(intent(sk, { nonce: 2 }));
    expect(chain.sent.map((s) => s.seq)).toEqual([0, 2]);
  });
});

describe('concurrency (spec 10 step 4 and the 50-agent demo)', () => {
  it('50 agents of one human pay at once against a 0.1 MEC cap: exactly 10 land, 40 revert HumanCapExceeded', async () => {
    const { relayer, chain } = setup();
    fund(chain, 'demo-human', 100_000n);
    const keys = Array.from({ length: 50 }, () => generateKey());
    for (const k of keys) chain.addAgent(k.pubkeyHex, 'demo-human');
    const results = await Promise.allSettled(keys.map((k) => relayer.pay(intent(k.privateKeyHex, { nonce: 1, amount: '10000' }))));
    const ok = results.filter((r) => r.status === 'fulfilled');
    const failed = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected').map((r) => r.reason as RelayError);
    expect(ok).toHaveLength(10);
    expect(failed).toHaveLength(40);
    for (const e of failed) {
      expect(e.reason).toBe('HumanCapExceeded');
      expect(e.status).toBe(400);
    }
    expect(chain.humanSpent.get('demo-human')).toBe(100_000n);
    // the relayer account's sequence was used 0..n-1 with no gaps or duplicates
    expect(chain.sent.map((s) => s.seq)).toEqual(chain.sent.map((_, i) => i));
  });

  it('serialises one agent: three intents with nonces 1,2,3 sent at once all land in order', async () => {
    const { relayer, chain } = setup();
    const { privateKeyHex: sk, pubkeyHex } = generateKey();
    chain.addAgent(pubkeyHex, 'h1');
    fund(chain, 'h1', 1_000_000n);
    const rs = await Promise.all([1, 2, 3].map((nonce) => relayer.pay(intent(sk, { nonce }))));
    expect(rs).toHaveLength(3);
    expect(chain.nonces.get(pubkeyHex)).toBe(3);
  });

  it('429 agent_busy when too many intents queue behind one agent', async () => {
    const { relayer, chain } = setup({ maxQueuedPerAgent: 2 });
    const { privateKeyHex: sk, pubkeyHex } = generateKey();
    chain.addAgent(pubkeyHex, 'h1');
    fund(chain, 'h1', 1_000_000n);
    const rs = await Promise.allSettled([1, 2, 3].map((nonce) => relayer.pay(intent(sk, { nonce }))));
    expect(rs.filter((r) => r.status === 'fulfilled')).toHaveLength(2);
    expect((rs[2] as PromiseRejectedResult).reason).toMatchObject({ status: 429, reason: 'agent_busy' });
  });
});

describe('HTTP + SDK pay()', () => {
  it('POST /v1/pay, GET /v1/status, schema errors, and PentosAgent.pay with one BadNonce retry', async () => {
    const { relayer, chain } = setup();
    const app = await buildServer({ relayer, logger: false });
    const url = await app.listen({ port: 0, host: '127.0.0.1' });
    try {
      const status = await (await fetch(`${url}/v1/status`)).json();
      expect(status).toMatchObject({ relayer_address: chain.address, balance_umec: '10000000', chain_id: CHAIN_ID });

      const missing = await fetch(`${url}/v1/pay`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"to":"x"}' });
      expect(missing.status).toBe(400);
      expect(await missing.json()).toMatchObject({ reason: 'invalid_intent' });

      fund(chain, 'h1', 25_000n);
      let staleOnce = true;
      const { privateKeyHex } = generateKey();
      const agent = PentosAgent.fromKey(privateKeyHex, {
        relayerUrl: url,
        chainId: CHAIN_ID,
        contract: CONTRACT,
        queryAgent: async (pk) => {
          // first read is stale (as if another pay just landed): forces one BadNonce retry
          const n = chain.nonces.get(pk)!;
          const nonce = staleOnce && n > 0 ? n - 1 : n;
          staleOnce = n > 0 ? false : staleOnce;
          return { nonce } as never;
        },
      });
      chain.addAgent(agent.pubkeyHex, 'h1');
      const r1 = await agent.pay({ to: MERCHANT, amount: '10000' });
      expect(r1.txHash).toMatch(/^[0-9A-F]{64}$/);
      const r2 = await agent.pay({ to: MERCHANT, amount: 10000n }); // first attempt is stale -> BadNonce -> retry
      expect(r2.height).toBeGreaterThan(0);
      expect(chain.nonces.get(agent.pubkeyHex)).toBe(2);
      const e = await agent.pay({ to: MERCHANT, amount: '10000' }).catch((x: unknown) => x);
      expect(e).toBeInstanceOf(PentosError);
      expect(e).toMatchObject({ status: 400, code: 'HumanCapExceeded' });
    } finally {
      await app.close();
    }
  });
});
