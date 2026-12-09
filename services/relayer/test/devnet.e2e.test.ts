/**
 * Relayer end to end on the local devnet (spec 6.3.4, M4, demo spend-cap scene):
 * a fresh human binds, deposits 1 MEC, sets a 0.1 MEC daily cap and registers
 * 50 agents with the `pay` scope. All 50 call PentosAgent.pay(0.01 MEC) at the
 * same moment through the relayer over HTTP. Exactly 10 land; 40 revert with
 * HumanCapExceeded. Each run uses a new human, so it can be repeated.
 *
 *   pnpm devnet start && pnpm --filter @pentos/relayer e2e
 */
import { resolve } from 'node:path';
import { config as loadEnv } from 'dotenv';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SigningCosmWasmClient } from '@cosmjs/cosmwasm-stargate';
import { DirectSecp256k1HdWallet } from '@cosmjs/proto-signing';
import { GasPrice } from '@cosmjs/stargate';
import { PentosAgent, PentosError } from '@pentos/agent';
import { bindPayload, didHash, signedNewAgent, signPayload, type SpendResponse } from '@pentos/shared';
import { CosmJsPayChain } from '../src/chain';
import { loadConfig } from '../src/config';
import { Relayer } from '../src/relay';
import { buildServer } from '../src/server';

const enabled = process.env.PENTOS_E2E === '1';
if (enabled) loadEnv({ path: resolve(__dirname, '../../../.env.devnet') });

type EnvKey =
  | 'PENTOS_RPC' | 'PENTOS_PREFIX' | 'PENTOS_DENOM' | 'PENTOS_GAS_PRICE' | 'PENTOS_CHAIN_ID'
  | 'PENTOS_CONTRACT' | 'ATTESTOR_PRIVATE_KEY' | 'DEPLOYER_MNEMONIC' | 'MERCHANT_ADDRESS';
const env = new Proxy({} as Record<EnvKey, string>, {
  get: (_t, k: string) => {
    const v = process.env[k];
    if (v === undefined) throw new Error(`${k} missing from .env.devnet`);
    return v;
  },
});

async function signer(mnemonic: string) {
  const wallet = await DirectSecp256k1HdWallet.fromMnemonic(mnemonic, { prefix: env.PENTOS_PREFIX });
  const address = (await wallet.getAccounts())[0]!.address;
  const client = await SigningCosmWasmClient.connectWithSigner(env.PENTOS_RPC, wallet, {
    gasPrice: GasPrice.fromString(env.PENTOS_GAS_PRICE),
  });
  return { address, client };
}

describe.skipIf(!enabled)('relayer on the devnet', () => {
  const N = 50;
  const AMOUNT = '10000'; // 0.01 MEC at 6 decimals
  const CAP = 100_000n; // 0.1 MEC: exactly 10 pays fit
  let human: Awaited<ReturnType<typeof signer>>;
  let chain: CosmJsPayChain;
  let app: Awaited<ReturnType<typeof buildServer>>;
  let url: string;
  const agents = Array.from({ length: N }, () => PentosAgent.generate().privateKeyHex);

  beforeAll(async () => {
    const contract = env.PENTOS_CONTRACT;
    const deployer = await signer(env.DEPLOYER_MNEMONIC);
    human = await signer((await DirectSecp256k1HdWallet.generate(12, { prefix: env.PENTOS_PREFIX })).mnemonic);
    await deployer.client.sendTokens(deployer.address, human.address, [{ denom: env.PENTOS_DENOM, amount: '5000000' }], 1.5);

    const did_hash = didHash(`did:me:devnet:e2e-relayer:${human.address}`);
    const expiry = Math.floor(Date.now() / 1000) + 3600;
    const sig = signPayload(
      env.ATTESTOR_PRIVATE_KEY,
      bindPayload({ chainId: env.PENTOS_CHAIN_ID, contract, owner: human.address, didHash: did_hash, expiry }),
    );
    await human.client.execute(human.address, contract, { bind_principal: { did_hash, expiry, attestor_sig: sig } }, 1.5);
    await human.client.execute(human.address, contract, { deposit: {} }, 1.5, undefined, [{ denom: env.PENTOS_DENOM, amount: '1000000' }]);
    await human.client.execute(human.address, contract, { set_human_cap: { daily_cap: CAP.toString() } }, 1.5);
    const exp = Math.floor(Date.now() / 1000) + 86400;
    await human.client.execute(
      human.address,
      contract,
      {
        register_agents: {
          agents: agents.map((sk, i) =>
            signedNewAgent(sk, { chainId: env.PENTOS_CHAIN_ID, contract, owner: human.address }, {
              label: `payer-${i}`,
              scopes: ['pay'],
              daily_spend_cap: CAP.toString(),
              expiry: exp,
            }),
          ),
        },
      },
      1.5,
    );

    const config = loadConfig(process.env);
    chain = await CosmJsPayChain.connect(config);
    const relayer = new Relayer({
      chain,
      chainId: config.chainId,
      contract: config.contract,
      prefix: config.prefix,
      gasPrice: config.gasPrice,
      alertBelow: config.alertBelow,
    });
    app = await buildServer({ relayer, logger: false });
    url = await app.listen({ host: '127.0.0.1', port: 0 });
  }, 120_000);

  afterAll(async () => {
    await app?.close();
    chain?.disconnect();
  });

  it('serves its status', async () => {
    const s = await (await fetch(`${url}/v1/status`)).json();
    expect(s).toMatchObject({ chain_id: env.PENTOS_CHAIN_ID, contract: env.PENTOS_CONTRACT });
    expect(BigInt(s.balance_umec)).toBeGreaterThan(1_000_000n);
  });

  it('50 agents pay at once against a 0.1 MEC cap: exactly 10 land, 40 HumanCapExceeded', async () => {
    const merchant = env.MERCHANT_ADDRESS;
    const before = BigInt((await human.client.getBalance(merchant, env.PENTOS_DENOM)).amount);
    const opts = { rpc: env.PENTOS_RPC, contract: env.PENTOS_CONTRACT, chainId: env.PENTOS_CHAIN_ID, relayerUrl: url };
    const t0 = Date.now();
    const results = await Promise.allSettled(agents.map((sk) => PentosAgent.fromKey(sk, opts).pay({ to: merchant, amount: AMOUNT })));
    const ms = Date.now() - t0;
    const ok = results.filter((r): r is PromiseFulfilledResult<{ txHash: string; height: number }> => r.status === 'fulfilled');
    const failed = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected').map((r) => r.reason as PentosError);
    const codes = failed.reduce<Record<string, number>>((m, e) => ((m[e.code] = (m[e.code] ?? 0) + 1), m), {});
    console.log(`50 pays in ${ms} ms over heights ${Math.min(...ok.map((r) => r.value.height))}-${Math.max(...ok.map((r) => r.value.height))}:`, { ok: ok.length, ...codes });

    expect(ok).toHaveLength(10);
    expect(failed).toHaveLength(40);
    for (const e of failed) expect(e).toMatchObject({ status: 400, code: 'HumanCapExceeded' });

    const after = BigInt((await human.client.getBalance(merchant, env.PENTOS_DENOM)).amount);
    expect(after - before).toBe(CAP);
    const spend = (await human.client.queryContractSmart(env.PENTOS_CONTRACT, { spend: { owner: human.address } })) as SpendResponse;
    expect(spend.human_spent).toBe(CAP.toString());
    const vault = (await human.client.queryContractSmart(env.PENTOS_CONTRACT, { vault: { owner: human.address } })) as unknown;
    expect(JSON.stringify(vault)).toContain(String(1_000_000n - CAP));
  }, 180_000);

  it('the next pay from a successful agent uses nonce 2 (read from chain)', async () => {
    const opts = { rpc: env.PENTOS_RPC, contract: env.PENTOS_CONTRACT, chainId: env.PENTOS_CHAIN_ID, relayerUrl: url };
    // raise the cap so a second pay fits, then pay again from every agent until one with nonce 1 is found
    await human.client.execute(human.address, env.PENTOS_CONTRACT, { set_human_cap: { daily_cap: (CAP + 10_000n).toString() } }, 1.5);
    for (const sk of agents) {
      const a = PentosAgent.fromKey(sk, opts);
      if ((await a.status()).nonce === 1) {
        await a.pay({ to: env.MERCHANT_ADDRESS, amount: AMOUNT });
        expect((await a.status()).nonce).toBe(2);
        return;
      }
    }
    throw new Error('no agent with nonce 1');
  }, 120_000);
});
