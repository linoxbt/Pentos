/**
 * On-chain smoke test against a deployed pentos contract (devnet or testnet).
 * Signs the bind attestation directly with ATTESTOR_PRIVATE_KEY (no attestor
 * service needed), then exercises the core flows with real transactions:
 *
 *   bind -> register 50 agents in one tx (gas measured) -> deposit + cap ->
 *   50 sequential pays vs the shared cap (exactly 10 land) -> RevokeAll
 *
 * Usage: PENTOS_ENV_FILE=.env.devnet tsx scripts/chain-smoke.ts
 * Prints gas used per step and the raw wasm event types/attributes, which is
 * what the gateway's websocket subscription must parse (spec 11.5 [CONFIRM]).
 */
import { config as loadEnv } from 'dotenv';
import { resolve } from 'node:path';
import { SigningCosmWasmClient } from '@cosmjs/cosmwasm-stargate';
import { DirectSecp256k1HdWallet } from '@cosmjs/proto-signing';
import { GasPrice } from '@cosmjs/stargate';
import { bindPayload, chainFromEnv, didHash, generateKey, parseContractError, payPayload, requireEndpoints, signedNewAgent, signPayload, type AgentView, type NewAgent, withMinFee, minFeeFromEnv, cometClient } from '@pentos/shared';

loadEnv({ path: resolve(process.env.PENTOS_ENV_FILE ?? '.env') });

const need = (k: string) => {
  const v = process.env[k];
  if (!v) throw new Error(`${k} not set`);
  return v;
};

async function main() {
  const cfg = chainFromEnv();
  requireEndpoints(cfg, ['rpc', 'contract']);
  const wallet = await DirectSecp256k1HdWallet.fromMnemonic(need('HUMAN_MNEMONIC'), { prefix: cfg.prefix });
  const relayerWallet = await DirectSecp256k1HdWallet.fromMnemonic(need('RELAYER_MNEMONIC'), { prefix: cfg.prefix });
  const human = (await wallet.getAccounts())[0]!.address;
  const relayer = (await relayerWallet.getAccounts())[0]!.address;
  const opts = { gasPrice: GasPrice.fromString(cfg.gasPrice) };
  const floor = { gasPrice: cfg.gasPrice, minFee: minFeeFromEnv(process.env, cfg.chainId) };
  const client = withMinFee(await SigningCosmWasmClient.createWithSigner(await cometClient(cfg.rpc), wallet, opts), floor);
  const relayerClient = withMinFee(await SigningCosmWasmClient.createWithSigner(await cometClient(cfg.rpc), relayerWallet, opts), floor);
  const chainId = await client.getChainId();
  const merchant = process.env.MERCHANT_ADDRESS ?? relayer;
  const c = cfg.contract;
  const log = (step: string, res: { gasUsed: bigint | number; transactionHash: string }) =>
    console.log(`${step.padEnd(28)} gas ${String(res.gasUsed).padStart(9)}  tx ${res.transactionHash}`);

  // 1. bind (attestation signed locally with the attestor key)
  const now = Math.floor(Date.now() / 1000);
  const expiry = now + 7 * 86400 - 60;
  const dh = didHash(`did:me:devnet-smoke-${human}`);
  const sig = signPayload(need('ATTESTOR_PRIVATE_KEY'), bindPayload({ chainId, contract: c, owner: human, didHash: dh, expiry }));
  const bind = await client.execute(human, c, { bind_principal: { did_hash: dh, expiry, attestor_sig: sig } }, 1.5);
  log('bind_principal', bind);
  for (const ev of bind.events.filter((e) => e.type.startsWith('wasm'))) {
    console.log(`  event ${ev.type}: ${ev.attributes.map((a) => `${a.key}=${a.value.slice(0, 20)}`).join(' ')}`);
  }

  // 2. register 50 agents in one tx
  const keys = Array.from({ length: 50 }, () => generateKey());
  const agents: NewAgent[] = keys.map((k, i) =>
    signedNewAgent(k.privateKeyHex, { chainId, contract: c, owner: human }, {
      label: `swarm-${String(i).padStart(2, '0')}`,
      scopes: ['tickets:buy', 'api:read', 'pay'],
      daily_spend_cap: '10000',
      expiry: now + 30 * 86400,
    }),
  );
  const reg = await client.execute(human, c, { register_agents: { agents } }, 1.5);
  log('register_agents x50', reg);

  // 3. vault + shared cap (0.1 MEC at 6 decimals)
  log('deposit 1 MEC', await client.execute(human, c, { deposit: {} }, 1.5, undefined, [{ denom: cfg.denom, amount: '1000000' }]));
  const spend = (await client.queryContractSmart(c, { spend: { owner: human } })) as { human_spent: string };
  const cap = BigInt(spend.human_spent) + 100_000n; // repeatable on the same UTC day
  log('set_human_cap', await client.execute(human, c, { set_human_cap: { daily_cap: cap.toString() } }, 1.5));

  // 4. 50 pays submitted by the relayer; exactly 10 should land
  let ok = 0;
  const errors: Record<string, number> = {};
  let payGas = 0n;
  for (const k of keys) {
    const view = (await client.queryContractSmart(c, { agent: { agent_pubkey: k.pubkeyHex } })) as AgentView;
    const nonce = view.nonce + 1;
    const pexp = Math.floor(Date.now() / 1000) + 300;
    const psig = signPayload(
      k.privateKeyHex,
      payPayload({ chainId, contract: c, agentPubkey: k.pubkeyHex, to: merchant, amount: '10000', nonce, expiry: pexp }),
    );
    const msg = { pay_signed: { agent_pubkey: k.pubkeyHex, to: merchant, amount: '10000', nonce, expiry: pexp, sig: psig } };
    try {
      const res = await relayerClient.execute(relayer, c, msg, 1.5);
      payGas = BigInt(res.gasUsed);
      ok++;
    } catch (err) {
      const name = parseContractError(String(err)) ?? 'other';
      errors[name] = (errors[name] ?? 0) + 1;
    }
  }
  console.log(`pay_signed x50                 ${ok} ok, rejected ${JSON.stringify(errors)}, gas/pay ~${payGas}`);
  if (ok !== 10) throw new Error(`expected exactly 10 pays, got ${ok}`);

  // 5. kill switch
  const revoke = await client.execute(human, c, { revoke_all: {} }, 1.5);
  log('revoke_all', revoke);
  for (const ev of revoke.events.filter((e) => e.type.startsWith('wasm'))) {
    console.log(`  event ${ev.type}: ${ev.attributes.map((a) => `${a.key}=${a.value.slice(0, 20)}`).join(' ')}`);
  }
  const after = (await client.queryContractSmart(c, { agent: { agent_pubkey: keys[0]!.pubkeyHex } })) as AgentView;
  if (after.valid || after.reason !== 'epoch') throw new Error(`agent still valid after revoke_all: ${JSON.stringify(after)}`);
  console.log('chain smoke test passed');
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
