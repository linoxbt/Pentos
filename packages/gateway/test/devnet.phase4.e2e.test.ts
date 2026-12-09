/**
 * Phase 4 on the local devnet (spec 6.3.5, 6.3.6, 11.5-11.7, M5):
 * - kill switch: RevokeAll is refused at the gateway in under 5 s through the
 *   CometBFT websocket alone (no manual eviction)
 * - receipts: SubmitReceipt lands on-chain and a served proof verifies against
 *   the on-chain merkle_root
 * - reports: auto-fired on 3 scope_denied; counted only once the admin verifies
 *   the service
 * Fresh humans and a new service id each run, so it repeats.
 *
 *   pnpm devnet start && pnpm --filter @pentos/gateway e2e
 */
import { resolve } from 'node:path';
import type { Server } from 'node:http';
import { config as loadEnv } from 'dotenv';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import express from 'express';
import { SigningCosmWasmClient } from '@cosmjs/cosmwasm-stargate';
import { DirectSecp256k1HdWallet } from '@cosmjs/proto-signing';
import { GasPrice } from '@cosmjs/stargate';
import { MsgExecuteContract } from 'cosmjs-types/cosmwasm/wasm/v1/tx';
import { PentosAgent } from '@pentos/agent';
import { bindPayload, didHash, pubkeyFromPrivate, generateKey, leafHashHex, signedNewAgent, signPayload, type Policy, type ReceiptView, type ReputationView } from '@pentos/shared';
import { createPentosGuard, policyHash, verifyProof, type PentosGuard } from '../src/index';
import { pentosExpress } from '../src/adapters/express';
import { startRedis, freePort } from './helpers';

const enabled = process.env.PENTOS_E2E === '1';
if (enabled) loadEnv({ path: resolve(__dirname, '../../../.env.devnet') });
type EnvKey =
  | 'PENTOS_RPC' | 'PENTOS_WS' | 'PENTOS_PREFIX' | 'PENTOS_DENOM' | 'PENTOS_GAS_PRICE' | 'PENTOS_CHAIN_ID'
  | 'PENTOS_CODE_ID' | 'ATTESTOR_PRIVATE_KEY' | 'DEPLOYER_MNEMONIC' | 'OPERATOR_MNEMONIC';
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
  const client = await SigningCosmWasmClient.connectWithSigner(env.PENTOS_RPC, wallet, { gasPrice: GasPrice.fromString(env.PENTOS_GAS_PRICE) });
  return { address, client };
}
type Signer = Awaited<ReturnType<typeof signer>>;

async function freshHuman(deployer: Signer, tag: string, agents: Array<{ a: PentosAgent; scopes: string[] }>) {
  const contract = p4Contract;
  const h = await signer((await DirectSecp256k1HdWallet.generate(12, { prefix: env.PENTOS_PREFIX })).mnemonic);
  await deployer.client.sendTokens(deployer.address, h.address, [{ denom: env.PENTOS_DENOM, amount: '5000000' }], 1.5);
  const did_hash = didHash(`did:me:devnet:${tag}:${h.address}`);
  const expiry = Math.floor(Date.now() / 1000) + 3600;
  const attestor_sig = signPayload(env.ATTESTOR_PRIVATE_KEY, bindPayload({ chainId: env.PENTOS_CHAIN_ID, contract, owner: h.address, didHash: did_hash, expiry }));
  await h.client.execute(h.address, contract, { bind_principal: { did_hash, expiry, attestor_sig } }, 1.5);
  const exp = expiry + 86400;
  await h.client.execute(
    h.address,
    contract,
    {
      register_agents: {
        agents: agents.map(({ a, scopes }, i) =>
          signedNewAgent(agentKeys.get(a)!, { chainId: env.PENTOS_CHAIN_ID, contract, owner: h.address }, { label: `${tag}-${i}`, scopes, daily_spend_cap: '0', expiry: exp }),
        ),
      },
    },
    1.5,
  );
  return { ...h, did_hash };
}

/**
 * This suite runs on its own contract instance with a short epoch: the contract
 * only takes receipts for epochs that have ended, and the shared devnet contract
 * uses 600 s epochs.
 */
const EPOCH_SECS = 6;
let p4Contract = '';
async function instantiateShortEpoch(deployer: Signer): Promise<string> {
  const msg = {
    admin: deployer.address,
    attestor_pubkey: Buffer.from(pubkeyFromPrivate(env.ATTESTOR_PRIVATE_KEY), 'hex').toString('base64'),
    denom: env.PENTOS_DENOM,
    epoch_secs: EPOCH_SECS,
    bind_ttl_max_secs: 604_800,
    max_agents_per_principal: 100,
  };
  const inst = await deployer.client.instantiate(deployer.address, Number(env.PENTOS_CODE_ID), msg, 'pentos-p4-e2e', 1.5, { admin: deployer.address });
  return inst.contractAddress;
}

/** Agent private keys, so each agent can sign its own registration (proof of possession). */
const agentKeys = new Map<PentosAgent, string>();
function newAgent(): PentosAgent {
  const g = PentosAgent.generate();
  agentKeys.set(g.agent, g.privateKeyHex);
  return g.agent;
}

describe.skipIf(!enabled)('phase 4 on the devnet', () => {
  const serviceId = `p4-${Date.now().toString(36)}`;
  const policy: Policy = {
    pentos: '1',
    service_id: serviceId,
    routes: { 'POST /tickets': { scope: 'tickets:buy', cost: 1 }, 'GET /events': { scope: 'api:read', cost: 0 } },
    per_human: { window: '1d', units: 10 },
    per_agent: { window: '1d', units: 0 },
    min_reputation: 0,
    require_bound: true,
  };
  const a1 = newAgent();
  const a2 = newAgent();
  const reader = newAgent();
  const b1 = newAgent();
  let deployer: Signer;
  let h1: Signer & { did_hash: string };
  let h2: Signer & { did_hash: string };
  let guard: PentosGuard;
  let redis: { url: string; stop: () => Promise<void> };
  let server: Server;
  let base: string;

  beforeAll(async () => {
    deployer = await signer(env.DEPLOYER_MNEMONIC);
    p4Contract = await instantiateShortEpoch(deployer);
    process.env.PENTOS_CONTRACT = p4Contract; // the agents read it when they query the registry
    h1 = await freshHuman(deployer, 'p4a', [
      { a: a1, scopes: ['tickets:buy', 'api:read'] },
      { a: a2, scopes: ['tickets:buy', 'api:read'] },
      { a: reader, scopes: ['api:read'] },
    ]);
    h2 = await freshHuman(deployer, 'p4b', [{ a: b1, scopes: ['tickets:buy', 'api:read'] }]);
    const operator = await signer(env.OPERATOR_MNEMONIC);
    // the SDK checks that the service is registered at the origin it calls
    const port = await freePort();
    await operator.client.execute(
      operator.address,
      p4Contract,
      { register_service: { service_id: serviceId, gateway_pubkey: generateKey().pubkeyHex, policy_hash: policyHash(policy), url: `http://127.0.0.1:${port}` } },
      1.5,
    );
    redis = await startRedis();
    guard = await createPentosGuard({
      policy,
      chain: { chainId: env.PENTOS_CHAIN_ID, rpc: env.PENTOS_RPC, ws: env.PENTOS_WS },
      contract: p4Contract,
      redis: { url: redis.url },
      operator: { mnemonic: env.OPERATOR_MNEMONIC, gasPrice: env.PENTOS_GAS_PRICE },
      receipts: { epochSecs: EPOCH_SECS, auto: false },
    });
    const app = express();
    app.use(pentosExpress(guard) as express.RequestHandler);
    app.post('/tickets', (_req, res) => {
      res.status(201).json({ ok: true });
    });
    app.get('/events', (_req, res) => {
      res.json({ ok: true });
    });
    server = app.listen(port, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    base = `http://127.0.0.1:${port}`;
    for (let i = 0; i < 50 && !guard.watcher?.websocketUp; i++) await new Promise((r) => setTimeout(r, 100));
  }, 180_000);

  afterAll(async () => {
    await guard?.close();
    await new Promise<void>((r) => (server ? server.close(() => r()) : r()));
    await redis?.stop();
  });

  const buy = (a: PentosAgent) => a.fetch(`${base}/tickets`, { method: 'POST', body: '{}', headers: { 'content-type': 'application/json' } });
  const code = (p: Promise<unknown>) => p.then(() => 'ok', (e: { code?: string }) => e.code ?? String(e));

  it('subscribes to the contract over the CometBFT websocket', () => {
    expect(guard.watcher?.websocketUp).toBe(true);
  });

  it('posts a receipt on-chain and a served proof verifies against the on-chain root', async () => {
    await buy(a1);
    await buy(a2);
    await buy(b1);
    const epoch = guard.currentEpoch();
    // receipts are accepted once the epoch has ended (block time, so allow a block)
    await new Promise((r) => setTimeout(r, ((epoch + 1) * EPOCH_SECS + 2) * 1000 - Date.now()));
    const posted = (await guard.postReceipt(epoch))!;
    expect(posted.txHash).toMatch(/^[0-9A-F]{64}$/);
    const onChain = (await deployer.client.queryContractSmart(p4Contract, { receipt: { service_id: serviceId, epoch } })) as ReceiptView;
    expect(onChain.merkle_root).toBe(posted.root);
    expect(onChain).toMatchObject({ total_units: posted.totalUnits, humans: posted.humans });
    for (const [did, units] of [[h1.did_hash, 2], [h2.did_hash, 1]] as const) {
      if (posted.humans < 2) break; // the 3 requests straddled an epoch boundary
      const p = await (await fetch(`${base}/pentos/v1/proof/${epoch}/${did}`)).json();
      expect(p.units).toBe(units);
      expect(p.leaf).toBe(leafHashHex(did, units));
      expect(verifyProof(p.leaf, p.proof, onChain.merkle_root)).toBe(true);
    }
    // the contract refuses a second receipt for the same epoch; the guard tolerates it
    expect(await guard.postReceipt(epoch)).toMatchObject({ root: posted.root });
  }, 60_000);

  it('auto-reports 3 scope_denied; counted only after the admin verifies the service', async () => {
    const rep = async () => (await deployer.client.queryContractSmart(p4Contract, { reputation: { owner: h1.address } })) as ReputationView;
    const before = await rep();
    for (let i = 0; i < 3; i++) expect(await code(buy(reader))).toBe('scope_denied');
    await guard.flush();
    expect((await rep()).reports_against).toBe(before.reports_against); // unverified service: stored, not counted

    await deployer.client.execute(deployer.address, p4Contract, { verify_service: { service_id: serviceId, verified: true } }, 1.5);
    const r = await guard.report({ agent: reader.pubkeyHex, reason: 'manual', evidence: { note: 'e2e' } });
    expect(r.counted).toBe(true);
    const after = await rep();
    expect(after.reports_against).toBe(before.reports_against + 1);
    expect(after.score).toBe(before.score - 100);
    const again = await guard.report({ agent: reader.pubkeyHex, reason: 'manual', evidence: { note: 'same day' } });
    expect(again.counted).toBe(false); // one strike per (service, owner, day)
  }, 60_000);

  it('kill switch: RevokeAll is refused at the gateway in under 5 s via the websocket', async () => {
    expect(await code(a1.fetch(`${base}/events`))).toBe('ok');
    expect(await code(a2.fetch(`${base}/events`))).toBe('ok'); // both cached
    expect(guard.watcher!.websocketUp).toBe(true);
    const evictionsBefore = guard.watcher!.evictions;
    // broadcast without waiting for inclusion: the clock starts when the human taps the button
    const msg = {
      typeUrl: '/cosmwasm.wasm.v1.MsgExecuteContract',
      value: MsgExecuteContract.fromPartial({
        sender: h1.address,
        contract: p4Contract,
        msg: new TextEncoder().encode(JSON.stringify({ revoke_all: {} })),
        funds: [],
      }),
    };
    const t0 = Date.now();
    const hash = await h1.client.signAndBroadcastSync(h1.address, [msg], 1.5);
    let c = 'ok';
    while (Date.now() - t0 < 10_000) {
      c = await code(a1.fetch(`${base}/events`));
      if (c !== 'ok') break;
      await new Promise((r) => setTimeout(r, 50));
    }
    const ms = Date.now() - t0;
    console.log(`revoke_all ${hash}: refused at the gateway ${ms} ms after broadcast (code ${c}, via websocket)`);
    expect(guard.watcher!.websocketUp).toBe(true); // no polling involved
    expect(guard.watcher!.evictions).toBeGreaterThan(evictionsBefore);
    expect(c).toBe('epoch');
    expect(ms).toBeLessThan(5000);
    expect(await code(a2.fetch(`${base}/events`))).toBe('epoch');
    // the other human is unaffected
    expect(await code(b1.fetch(`${base}/events`))).toBe('ok');
  }, 60_000);
});
