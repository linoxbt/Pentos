import { describe, expect, it } from 'vitest';
import { generateKey } from '@pentos/shared';
import { waitForTx, type TxLookup } from '../src/chain';
import { loadConfig } from '../src/config';
import { buildServer } from '../src/server';
import { fund, intent, memoryLogger, MERCHANT, OWNER, refusal, setup, sleep } from './helpers';

const agentOf = (chain: ReturnType<typeof setup>['chain'], human: string) => {
  const k = generateKey();
  chain.addAgent(k.pubkeyHex, human);
  return k.privateKeyHex;
};

describe('gas budgets (audit S4)', () => {
  it('429 agent_budget_exceeded once one agent used its tx budget, before simulating', async () => {
    const { relayer, chain } = setup({ budget: { agentMaxTxs: 2 } });
    fund(chain, 'h1', 1_000_000n);
    const sk = agentOf(chain, 'h1');
    await relayer.pay(intent(sk, { nonce: 1 }));
    await relayer.pay(intent(sk, { nonce: 2 }));
    const sims = chain.simulations;
    const e = await refusal(relayer.pay(intent(sk, { nonce: 3 })));
    expect(e).toMatchObject({ status: 429, reason: 'agent_budget_exceeded', extra: { limit: 'txs' } });
    expect(e.extra.retry_after).toBeGreaterThan(0);
    expect(chain.simulations).toBe(sims);
    expect(chain.sent).toHaveLength(2);
    // another agent of the same human still has its own budget
    await relayer.pay(intent(agentOf(chain, 'h1'), { nonce: 1 }));
  });

  it('429 principal_budget_exceeded across all agents of one human; other humans unaffected', async () => {
    const { relayer, chain } = setup({ budget: { principalMaxTxs: 3 } });
    fund(chain, 'h1', 1_000_000n);
    fund(chain, 'h2', 1_000_000n);
    const agents = Array.from({ length: 5 }, () => agentOf(chain, 'h1'));
    const rs = await Promise.allSettled(agents.map((sk) => relayer.pay(intent(sk, { nonce: 1 }))));
    expect(rs.filter((r) => r.status === 'fulfilled')).toHaveLength(3);
    for (const r of rs.filter((r): r is PromiseRejectedResult => r.status === 'rejected')) {
      expect(r.reason).toMatchObject({ status: 429, reason: 'principal_budget_exceeded' });
    }
    expect(chain.sent).toHaveLength(3);
    await relayer.pay(intent(agentOf(chain, 'h2'), { nonce: 1 }));
  });

  it('counts gas too, and the window rolls', async () => {
    let now = 1_000_000;
    // fee gas per pay = ceil(150000 x 1.5) = 225000
    const { relayer, chain } = setup({ budget: { principalMaxGas: 450_000, windowMs: 60_000 }, nowMs: () => now });
    fund(chain, 'h1', 1_000_000n);
    const sk = agentOf(chain, 'h1');
    await relayer.pay(intent(sk, { nonce: 1 }));
    await relayer.pay(intent(sk, { nonce: 2 }));
    const e = await refusal(relayer.pay(intent(sk, { nonce: 3 })));
    expect(e).toMatchObject({ status: 429, reason: 'principal_budget_exceeded', extra: { limit: 'gas' } });
    now += 60_001;
    await relayer.pay(intent(sk, { nonce: 3 }));
  });

  it('a broadcast refused by CheckTx does not use budget', async () => {
    const { relayer, chain } = setup({ budget: { agentMaxTxs: 1 } });
    fund(chain, 'h1', 1_000_000n);
    const sk = agentOf(chain, 'h1');
    chain.failNextSend = 'Broadcasting transaction failed with code 19 (codespace: sdk). Log: tx already in mempool';
    expect(await refusal(relayer.pay(intent(sk, { nonce: 1 })))).toMatchObject({ status: 502, reason: 'broadcast_failed' });
    await relayer.pay(intent(sk, { nonce: 1 }));
  });

  it('refuses dust below the minimum amount (default 1000 umec), configurable', async () => {
    const { relayer, chain } = setup();
    fund(chain, 'h1', 1_000_000n);
    const sk = agentOf(chain, 'h1');
    const e = await refusal(relayer.pay(intent(sk, { nonce: 1, amount: '999' })));
    expect(e).toMatchObject({ status: 400, reason: 'amount_below_minimum', extra: { min_amount: '1000' } });
    expect(chain.simulations).toBe(0);
    await relayer.pay(intent(sk, { nonce: 1, amount: '1000' }));
    const { relayer: r2, chain: c2 } = setup({ minAmount: 1n });
    fund(c2, 'h1', 1_000_000n);
    await r2.pay(intent(agentOf(c2, 'h1'), { nonce: 1, amount: '1' }));
  });

  it("refuses payments to the paying human's own address unless allowed", async () => {
    const { relayer, chain } = setup();
    fund(chain, OWNER, 1_000_000n);
    const sk = agentOf(chain, OWNER);
    const e = await refusal(relayer.pay(intent(sk, { nonce: 1, to: OWNER })));
    expect(e).toMatchObject({ status: 400, reason: 'self_payment_refused' });
    expect(chain.sent).toHaveLength(0);
    const { relayer: r2, chain: c2 } = setup({ allowSelfPay: true });
    fund(c2, OWNER, 1_000_000n);
    await r2.pay(intent(agentOf(c2, OWNER), { nonce: 1, to: OWNER }));
  });

  it('caches the agent -> principal lookup, and maps unknown agents to AgentNotFound', async () => {
    const { relayer, chain } = setup();
    fund(chain, 'h1', 1_000_000n);
    const sk = agentOf(chain, 'h1');
    await relayer.pay(intent(sk, { nonce: 1 }));
    await relayer.pay(intent(sk, { nonce: 2 }));
    expect(chain.agentQueries).toBe(1);
    const e = await refusal(relayer.pay(intent(generateKey().privateKeyHex, { nonce: 1 })));
    expect(e).toMatchObject({ status: 400, reason: 'AgentNotFound' });
  });

  it('HTTP: 429 with retry-after', async () => {
    const { relayer, chain } = setup({ budget: { agentMaxTxs: 1 } });
    fund(chain, 'h1', 1_000_000n);
    const sk = agentOf(chain, 'h1');
    const app = await buildServer({ relayer, logger: false });
    try {
      const post = (n: number) => app.inject({ method: 'POST', url: '/v1/pay', payload: intent(sk, { nonce: n }) });
      expect((await post(1)).statusCode).toBe(200);
      const res = await post(2);
      expect(res.statusCode).toBe(429);
      expect(res.json()).toMatchObject({ reason: 'agent_budget_exceeded', limit: 'txs' });
      expect(Number(res.headers['retry-after'])).toBeGreaterThan(0);
    } finally {
      await app.close();
    }
  });
});

describe('sequence recovery (audit B3)', () => {
  it('parses "expected N" from a mismatch instead of trusting the lagging committed sequence', async () => {
    // slow blocks: txs stay in the mempool, so the committed sequence lags
    const { relayer, chain } = setup({ blockMs: 400 });
    fund(chain, 'h1', 1_000_000n);
    const [a, b, c] = [agentOf(chain, 'h1'), agentOf(chain, 'h1'), agentOf(chain, 'h1')];
    const first = relayer.pay(intent(a, { nonce: 1 })); // seq 0, pending
    while (chain.sent.length < 1) await sleep(2);
    // a network error on b's broadcast: the relayer no longer knows its sequence
    chain.failNextSend = 'fetch failed: socket hang up';
    expect(await refusal(relayer.pay(intent(b, { nonce: 1 })))).toMatchObject({ status: 502, reason: 'broadcast_failed' });
    // c: committed sequence is still 0 (seq 0 pending) -> mismatch "expected 1" -> retry with 1
    await relayer.pay(intent(c, { nonce: 1 }));
    await first;
    expect(chain.sent.map((s) => s.seq)).toEqual([0, 1]);
    expect(chain.attempts).toEqual([0, 1, 0, 1]);
  });

  it('after a tx_timeout (tx dropped), resyncs in queue order and the next pay lands', async () => {
    const { relayer, chain } = setup({ txTimeoutMs: 300 });
    fund(chain, 'h1', 1_000_000n);
    const sk = agentOf(chain, 'h1');
    chain.dropNext = true;
    const e = await refusal(relayer.pay(intent(sk, { nonce: 1 })));
    expect(e).toMatchObject({ status: 504, reason: 'tx_timeout' });
    // the dropped tx used sequence 0 locally; the chain never saw it land
    const r = await relayer.pay(intent(sk, { nonce: 1 }));
    expect(r.height).toBeGreaterThan(0);
    expect(chain.sent.map((s) => s.seq)).toEqual([0, 0]);
    expect(chain.nonces.get(intent(sk, { nonce: 1 }).agent_pubkey)).toBe(1);
  });

  it('a timeout of one agent does not clobber the sequence of txs queued after it', async () => {
    const { relayer, chain } = setup({ txTimeoutMs: 250, blockMs: 100 });
    fund(chain, 'h1', 1_000_000n);
    const [a, b, c] = [agentOf(chain, 'h1'), agentOf(chain, 'h1'), agentOf(chain, 'h1')];
    chain.dropNext = true;
    const dropped = refusal(relayer.pay(intent(a, { nonce: 1 })));
    // settled, not all(): one of them may fail while we still await `dropped`, and a
    // rejection with no handler yet is reported as unhandled
    const others = Promise.allSettled([relayer.pay(intent(b, { nonce: 1 })), relayer.pay(intent(c, { nonce: 1 }))]);
    expect(await dropped).toMatchObject({ reason: 'tx_timeout' });
    const rs = await others;
    // b and c were evicted with the dropped tx (recheck) or landed; either way the
    // relayer recovers and the next pays land with no mismatch failures
    expect(rs).toHaveLength(2);
    await relayer.pay(intent(a, { nonce: 1 }));
    const d = agentOf(chain, 'h1');
    await relayer.pay(intent(d, { nonce: 1 }));
  });
});

describe('hung RPCs (audit P2)', () => {
  it('a hung broadcast fails with 504 after the RPC timeout and does not stall the queue', async () => {
    const { relayer, chain } = setup({ rpcTimeoutMs: 150 });
    fund(chain, 'h1', 1_000_000n);
    chain.hangSend = true;
    const t0 = Date.now();
    const e = await refusal(relayer.pay(intent(agentOf(chain, 'h1'), { nonce: 1 })));
    expect(e).toMatchObject({ status: 504, reason: 'broadcast_timeout' });
    expect(Date.now() - t0).toBeLessThan(1000);
    chain.hangSend = false;
    const r = await relayer.pay(intent(agentOf(chain, 'h1'), { nonce: 1 }));
    expect(r.height).toBeGreaterThan(0);
  });

  it('a hung simulation fails with 504 chain_timeout', async () => {
    const { relayer, chain } = setup({ rpcTimeoutMs: 100 });
    fund(chain, 'h1', 1_000_000n);
    chain.hangSimulate = true;
    expect(await refusal(relayer.pay(intent(agentOf(chain, 'h1'), { nonce: 1 })))).toMatchObject({ status: 504, reason: 'chain_timeout' });
  });
});

describe('waitForTx fallbacks (audit P2: tx indexing off)', () => {
  const HASH = 'AB'.repeat(32);
  function lookup(over: Partial<TxLookup> & { tip?: () => number } = {}): TxLookup {
    let h = 10;
    return {
      getTx: async () => null, // indexing off
      height: async () => (over.tip ? over.tip() : ++h),
      blockTxHashes: async (height) => (height === 12 ? ['00'.repeat(32), HASH] : []),
      blockResult: async (_h, i) => ({ code: i === 1 ? 0 : 9, gasUsed: 123, log: '' }),
      sequence: async () => 0,
      ...over,
    };
  }

  it('uses the tx indexer when it has the tx', async () => {
    const tx = { height: 7, code: 0, gasUsed: 1, log: '' };
    expect(await waitForTx(lookup({ getTx: async () => tx }), HASH, { timeoutMs: 1000, pollMs: 5 })).toEqual(tx);
  });

  it('scans new blocks for the tx hash and reads block_results when the indexer has nothing', async () => {
    const r = await waitForTx(lookup(), HASH.toLowerCase(), { timeoutMs: 2000, pollMs: 5 });
    expect(r).toEqual({ height: 12, code: 0, gasUsed: 123, log: '' });
  });

  it('falls back to the account sequence when blocks cannot be read', async () => {
    const l = lookup({
      blockTxHashes: async () => {
        throw new Error('height 12 is not available, lowest height is 9000');
      },
      sequence: async () => 6,
    });
    const r = await waitForTx(l, HASH, { timeoutMs: 2000, pollMs: 5, sequence: 5 });
    expect(r).toMatchObject({ unknown: true });
  });

  it('returns null on timeout when nothing shows up, even if every call hangs', async () => {
    const hang = () => new Promise<never>(() => {});
    const l = lookup({ getTx: hang, height: hang, sequence: hang });
    const t0 = Date.now();
    expect(await waitForTx(l, HASH, { timeoutMs: 300, pollMs: 5, rpcTimeoutMs: 50, sequence: 5 })).toBeNull();
    expect(Date.now() - t0).toBeLessThan(1000);
  });
});

describe('balance alerts (spec 10 step 5)', () => {
  it('a periodic check alerts below 1 MEC even when no pay succeeds', async () => {
    const { log, lines } = memoryLogger();
    const { relayer, chain } = setup({ logger: log, alertBelow: 1_000_000n, keepAbove: 5_000_000n });
    chain.bal = 500_000n;
    const stop = relayer.startBalanceMonitor(30);
    await sleep(100);
    stop();
    expect(chain.balanceCalls).toBeGreaterThanOrEqual(2);
    expect(lines.some((l) => l.level === 'error' && /BALANCE LOW/.test(l.msg ?? ''))).toBe(true);
  });

  it('warns below the 5 MEC float', async () => {
    const { log, lines } = memoryLogger();
    const { relayer, chain } = setup({ logger: log, alertBelow: 1_000_000n, keepAbove: 5_000_000n });
    chain.bal = 2_000_000n;
    await relayer.checkBalance();
    expect(lines).toEqual([expect.objectContaining({ level: 'warn', msg: expect.stringMatching(/5 MEC/) })]);
  });

  it('checks the balance when a broadcast is refused for an insufficient fee', async () => {
    const { log, lines } = memoryLogger();
    const { relayer, chain } = setup({ logger: log, alertBelow: 1_000_000n });
    fund(chain, 'h1', 1_000_000n);
    chain.bal = 10n;
    chain.failNextSend = 'Broadcasting transaction failed with code 13 (codespace: sdk). Log: insufficient fees; got: 10umec required: 4500umec: insufficient fee';
    await refusal(relayer.pay(intent(agentOf(chain, 'h1'), { nonce: 1 })));
    await sleep(20);
    expect(lines.some((l) => l.level === 'error' && /BALANCE LOW/.test(l.msg ?? ''))).toBe(true);
  });
});

describe('config and proxy', () => {
  const base = { PENTOS_RPC: 'http://rpc', PENTOS_CONTRACT: 'me1c', RELAYER_MNEMONIC: 'x' };

  it('requires explicit CORS origins in production, allows a deliberate "*"', () => {
    expect(() => loadConfig({ ...base, NODE_ENV: 'production' })).toThrow(/RELAYER_CORS_ORIGINS/);
    expect(loadConfig({ ...base, NODE_ENV: 'production', RELAYER_CORS_ORIGINS: '*' }).corsOrigins).toBe(true);
    expect(loadConfig({ ...base, NODE_ENV: 'production', RELAYER_CORS_ORIGINS: 'https://a.test, https://b.test' }).corsOrigins).toEqual([
      'https://a.test',
      'https://b.test',
    ]);
    expect(loadConfig(base).corsOrigins).toBe(true);
  });

  it('parses budgets, minimum, self-pay, timeouts and trust-proxy hops', () => {
    const c = loadConfig({
      ...base,
      RELAYER_BUDGET_WINDOW_SECS: '60',
      RELAYER_PRINCIPAL_MAX_TXS: '7',
      RELAYER_AGENT_MAX_GAS: '1000000',
      RELAYER_MIN_AMOUNT: '5',
      RELAYER_ALLOW_SELF_PAY: '1',
      RELAYER_RPC_TIMEOUT_MS: '3000',
      RELAYER_TRUST_PROXY: '2',
    });
    expect(c.budget).toMatchObject({ windowMs: 60_000, principalMaxTxs: 7, agentMaxGas: 1_000_000, agentMaxTxs: 60 });
    expect(c).toMatchObject({ minAmount: 5n, allowSelfPay: true, rpcTimeoutMs: 3000, trustProxy: 2 });
    const d = loadConfig(base);
    expect(d).toMatchObject({ minAmount: 1000n, allowSelfPay: false, trustProxy: 0 });
    expect(loadConfig({ ...base, TRUST_PROXY: '1' }).trustProxy).toBe(1);
    expect(() => loadConfig({ ...base, RELAYER_TRUST_PROXY: 'yes' })).toThrow(/TRUST_PROXY/);
    expect(() => loadConfig({ ...base, RELAYER_MIN_AMOUNT: '-1' })).toThrow(/MIN_AMOUNT/);
    expect(() => loadConfig({ ...base, PORT: 'x' })).toThrow(/PORT/);
    expect(() => loadConfig({ ...base, RELAYER_RATE_IP: 'lots' })).toThrow(/RELAYER_RATE_IP/);
    expect(() => loadConfig({ ...base, RELAYER_MAX_QUEUED_PER_AGENT: '0' })).toThrow(/QUEUED/);
    expect(() => loadConfig({ ...base, RELAYER_GAS_MULTIPLIER: 'NaN' })).toThrow(/GAS_MULTIPLIER/);
    expect(() => loadConfig({ ...base, RELAYER_GAS_MULTIPLIER: '0.5' })).toThrow(/GAS_MULTIPLIER/);
    expect(loadConfig({ ...base, RELAYER_GAS_MULTIPLIER: '1.3' }).gasMultiplier).toBe(1.3);
  });

  it('ignores X-Forwarded-For by default; trusts it for the configured hops', async () => {
    const { relayer } = setup();
    const hit = (app: Awaited<ReturnType<typeof buildServer>>, xff: string) =>
      app.inject({ method: 'GET', url: '/healthz', remoteAddress: '10.0.0.1', headers: { 'x-forwarded-for': xff } });
    const strict = await buildServer({ relayer, logger: false, perIpPerMin: 2 });
    expect([(await hit(strict, '1.1.1.1')).statusCode, (await hit(strict, '2.2.2.2')).statusCode, (await hit(strict, '3.3.3.3')).statusCode]).toEqual([
      200, 200, 429,
    ]);
    await strict.close();
    const proxied = await buildServer({ relayer, logger: false, perIpPerMin: 2, trustProxy: 1 });
    const codes = [];
    for (const ip of ['1.1.1.1', '2.2.2.2', '3.3.3.3', '4.4.4.4']) codes.push((await hit(proxied, ip)).statusCode);
    expect(codes).toEqual([200, 200, 200, 200]);
    await proxied.close();
  });
});

describe('demo still fits the default budgets', () => {
  it('50 agents of one human: 10 land, 40 revert, none refused by budgets', async () => {
    const { relayer, chain } = setup();
    fund(chain, 'demo-human', 100_000n);
    const keys = Array.from({ length: 50 }, () => agentOf(chain, 'demo-human'));
    const rs = await Promise.allSettled(keys.map((sk) => relayer.pay(intent(sk, { nonce: 1, to: MERCHANT }))));
    expect(rs.filter((r) => r.status === 'fulfilled')).toHaveLength(10);
    expect(relayer.stats.budgetRefused).toBe(0);
  });
});

describe('MEC decimals', () => {
  const base = { PENTOS_RPC: 'http://rpc', PENTOS_CONTRACT: 'me1c', RELAYER_MNEMONIC: 'x' };
  it('defaults to 8 on ME Hub (1 MEC = 10^8 umec) and 6 on other chains', () => {
    expect(loadConfig(base).decimals).toBe(8);
    expect(loadConfig({ ...base, PENTOS_CHAIN_ID: 'mechain_400-1' }).alertBelow).toBe(100_000_000n);
    expect(loadConfig({ ...base, PENTOS_CHAIN_ID: 'pentos-devnet-1' }).decimals).toBe(6);
    expect(loadConfig({ ...base, PENTOS_MEC_DECIMALS: '6' }).decimals).toBe(6);
  });
});

describe('balance thresholds', () => {
  const base = { PENTOS_RPC: 'http://rpc', PENTOS_CONTRACT: 'me1c', RELAYER_MNEMONIC: 'x' };
  it('default to 1 and 5 MEC, and take MEC amounts from env', () => {
    expect(loadConfig(base).alertBelow).toBe(100_000_000n);
    expect(loadConfig(base).keepAbove).toBe(500_000_000n);
    const c = loadConfig({ ...base, RELAYER_ALERT_BELOW_MEC: '0.05', RELAYER_KEEP_ABOVE_MEC: '0.2' });
    expect([c.alertBelow, c.keepAbove]).toEqual([5_000_000n, 20_000_000n]);
    expect(() => loadConfig({ ...base, RELAYER_ALERT_BELOW_MEC: 'lots' })).toThrow(/RELAYER_ALERT_BELOW_MEC/);
  });
});
