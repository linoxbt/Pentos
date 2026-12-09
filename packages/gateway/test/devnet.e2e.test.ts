/**
 * Gateway end to end on the local devnet (spec 6.3.3, M3):
 * a fresh human is funded, bound and registers real agents; an operator
 * registers a service with the policy hash; an Express service behind
 * pentosExpress reads the registry from the chain and keeps quota in a real
 * Redis. Each run uses a new human and service id, so it can be repeated.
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
import { PentosAgent, PentosError } from '@pentos/agent';
import { bindPayload, didHash, generateKey, signedNewAgent, signPayload, type Policy } from '@pentos/shared';
import { createPentosGuard, IoRedisStore, PolicyHashMismatchError, policyHash, type PentosGuard } from '../src/index';
import { pentosExpress } from '../src/adapters/express';
import { startRedis, freePort } from './helpers';

const enabled = process.env.PENTOS_E2E === '1';
if (enabled) loadEnv({ path: resolve(__dirname, '../../../.env.devnet') });
/** required env, read lazily (only when the suite is enabled) */
type EnvKey =
  | 'PENTOS_RPC' | 'PENTOS_WS' | 'PENTOS_PREFIX' | 'PENTOS_DENOM' | 'PENTOS_GAS_PRICE' | 'PENTOS_CHAIN_ID'
  | 'PENTOS_CONTRACT' | 'ATTESTOR_PRIVATE_KEY' | 'DEPLOYER_MNEMONIC' | 'OPERATOR_MNEMONIC';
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

describe.skipIf(!enabled)('gateway on the devnet', () => {
  const runId = Date.now().toString(36);
  const serviceId = `e2e-${runId}`;
  const policy: Policy = {
    pentos: '1',
    service_id: serviceId,
    routes: {
      'POST /tickets': { scope: 'tickets:buy', cost: 1 },
      'GET /events': { scope: 'api:read', cost: 0 },
    },
    per_human: { window: '1d', units: 2 },
    per_agent: { window: '1d', units: 0 },
    min_reputation: 300,
    require_bound: true,
  };
  // keys are kept so each agent can sign its own registration (proof of possession)
  const generated = { a1: PentosAgent.generate(), a2: PentosAgent.generate(), reader: PentosAgent.generate() };
  const agents: Record<'a1' | 'a2' | 'reader', PentosAgent> = {
    a1: generated.a1.agent,
    a2: generated.a2.agent,
    reader: generated.reader.agent,
  };
  let human: Awaited<ReturnType<typeof signer>>;
  let guard: PentosGuard;
  let redis: { url: string; stop: () => Promise<void> };
  let server: Server;
  let base: string;
  let did_hash: string;

  beforeAll(async () => {
    const contract = env.PENTOS_CONTRACT;
    const deployer = await signer(env.DEPLOYER_MNEMONIC);
    const operator = await signer(env.OPERATOR_MNEMONIC);

    // a fresh human: fund, bind (stub ME ID, attestor key from .env.devnet)
    const mnemonic = (await DirectSecp256k1HdWallet.generate(12, { prefix: env.PENTOS_PREFIX })).mnemonic;
    human = await signer(mnemonic);
    await deployer.client.sendTokens(deployer.address, human.address, [{ denom: env.PENTOS_DENOM, amount: '5000000' }], 1.5);
    did_hash = didHash(`did:me:devnet:e2e:${human.address}`);
    const expiry = Math.floor(Date.now() / 1000) + 3600;
    const sig = signPayload(
      env.ATTESTOR_PRIVATE_KEY,
      bindPayload({ chainId: env.PENTOS_CHAIN_ID, contract, owner: human.address, didHash: did_hash, expiry }),
    );
    await human.client.execute(human.address, contract, { bind_principal: { did_hash, expiry, attestor_sig: sig } }, 1.5);

    // the human registers three agents; only two may buy tickets
    const exp = Math.floor(Date.now() / 1000) + 86400;
    const reg = { chainId: env.PENTOS_CHAIN_ID, contract, owner: human.address };
    const mkAgent = (k: keyof typeof generated, label: string, scopes: string[]) =>
      signedNewAgent(generated[k].privateKeyHex, reg, { label, scopes, daily_spend_cap: '0', expiry: exp });
    await human.client.execute(
      human.address,
      contract,
      {
        register_agents: {
          agents: [
            mkAgent('a1', 'buyer-1', ['tickets:buy', 'api:read']),
            mkAgent('a2', 'buyer-2', ['tickets:buy', 'api:read']),
            mkAgent('reader', 'reader', ['api:read']),
          ],
        },
      },
      1.5,
    );

    // the operator registers the service with the policy hash
    const gw = generateKey();
    // the SDK checks that the service is registered at the origin it calls
    const port = await freePort();
    await operator.client.execute(
      operator.address,
      contract,
      { register_service: { service_id: serviceId, gateway_pubkey: gw.pubkeyHex, policy_hash: policyHash(policy), url: `http://127.0.0.1:${port}` } },
      1.5,
    );

    redis = await startRedis();
    guard = await createPentosGuard({
      policy,
      chain: { chainId: env.PENTOS_CHAIN_ID, rpc: env.PENTOS_RPC, ws: env.PENTOS_WS },
      contract,
      redis: { url: redis.url },
    });

    const app = express();
    app.use(pentosExpress(guard) as express.RequestHandler);
    app.post('/tickets', (req, res) => {
      const p = (req as typeof req & { pentos: { didHash: string; remaining: number } }).pentos;
      res.status(201).json({ ticket: `T-${Math.random().toString(36).slice(2, 8)}`, qty: req.body.qty, did: p.didHash, remaining: p.remaining });
    });
    app.get('/events', (_req, res) => {
      res.json({ events: ['launch'] });
    });
    server = app.listen(port, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    base = `http://127.0.0.1:${port}`;
  }, 120_000);

  afterAll(async () => {
    await new Promise<void>((r) => (server ? server.close(() => r()) : r()));
    await redis?.stop();
  });

  const buy = (a: PentosAgent) =>
    a.fetch(`${base}/tickets`, { method: 'POST', body: JSON.stringify({ qty: 1 }), headers: { 'content-type': 'application/json' } });

  it('boot check passed against the on-chain policy hash; discovery serves the on-chain gateway key', async () => {
    const d = await agents.a1.discover(base);
    expect(d).toMatchObject({ service_id: serviceId, chain_id: env.PENTOS_CHAIN_ID, contract: env.PENTOS_CONTRACT, policy_hash: policyHash(policy) });
    expect(d.gateway_pubkey).toMatch(/^0[23][0-9a-f]{64}$/);
  });

  it('refuses to boot with a policy that differs from the chain', async () => {
    const tampered = { ...policy, per_human: { window: '1d' as const, units: 1000 } };
    await expect(
      createPentosGuard({ policy: tampered, chain: { chainId: env.PENTOS_CHAIN_ID, rpc: env.PENTOS_RPC }, contract: env.PENTOS_CONTRACT, redis: { url: redis.url } }),
    ).rejects.toBeInstanceOf(PolicyHashMismatchError);
  });

  it('real agents share one quota per human; scope and unknown agents are refused', async () => {
    expect(await agents.a1.status()).toMatchObject({ valid: true, did_hash });
    const r1 = await buy(agents.a1);
    expect(r1.status).toBe(201);
    expect(await r1.json()).toMatchObject({ qty: 1, did: did_hash, remaining: 1 });
    const r2 = await buy(agents.a2);
    expect(r2.status).toBe(201);
    expect((await r2.json()).remaining).toBe(0);

    const e = await buy(agents.a1).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(PentosError);
    expect(e).toMatchObject({ status: 429, code: 'human_quota_exhausted', remaining: 0 });
    expect((await agents.a2.quota(base)).remaining).toBe(0);

    // cost-0 reads still work after the quota is gone
    expect((await agents.reader.fetch(`${base}/events`)).status).toBe(200);
    await expect(buy(agents.reader)).rejects.toMatchObject({ status: 403, code: 'scope_denied' });
    await expect(buy(PentosAgent.generate().agent)).rejects.toMatchObject({ status: 401, code: 'unknown_agent' });

    const usage = await guard.usage(guard.currentEpoch());
    expect(usage[did_hash]).toBe('2');
  }, 60_000);

  it('a revoked agent is refused once its cache entry is evicted (Phase 4 wires the event)', async () => {
    const tx = await human.client.execute(human.address, env.PENTOS_CONTRACT, { revoke_agent: { agent_pubkey: agents.reader.pubkeyHex } }, 1.5);
    expect(tx.events.some((ev) => ev.type === 'wasm-agent_revoke')).toBe(true);
    guard.registry.evictAgent(agents.reader.pubkeyHex);
    await expect(agents.reader.fetch(`${base}/events`)).rejects.toMatchObject({ status: 401, code: 'revoked' });
  }, 60_000);
});
