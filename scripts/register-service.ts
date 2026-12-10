/**
 * Register (or update) a Pentos service on-chain from its policy file (spec 20, step 7).
 *
 *   PENTOS_ENV_FILE=.env.devnet pnpm service:register --policy apps/demo/policy.json --url http://127.0.0.1:3000 [--verify]
 *
 * Sends RegisterService from OPERATOR_MNEMONIC with the RFC 8785 policy hash, or
 * UpdatePolicy when the service already exists with a different hash. The gateway
 * pubkey is the operator account's secp256k1 key unless GATEWAY_PUBKEY is set.
 * --verify marks the service verified from the admin (ADMIN_MNEMONIC, else DEPLOYER_MNEMONIC), so its
 * abuse reports count toward reputation. The verify pins the gateway key, URL and policy hash this
 * script just registered (contract 0.4.0), so an operator cannot swap them before the verify lands.
 */
import { config as loadEnv } from 'dotenv';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { SigningCosmWasmClient } from '@cosmjs/cosmwasm-stargate';
import { DirectSecp256k1HdWallet } from '@cosmjs/proto-signing';
import { GasPrice } from '@cosmjs/stargate';
import { bytesToHex, type ExecuteMsg, type Policy, type ServiceView, withMinFee, minFeeFromEnv, cometClient } from '@pentos/shared';
import { policyHash, validatePolicy } from '@pentos/gateway';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export interface RegisterServiceOpts {
  rpc: string;
  contract: string;
  prefix: string;
  gasPrice: string;
  operatorMnemonic: string;
  /** admin mnemonic, only for verify */
  adminMnemonic?: string;
  policy: Policy;
  url: string;
  gatewayPubkey?: string;
  verify?: boolean;
}

export interface RegisterServiceResult {
  serviceId: string;
  policyHash: string;
  action: 'registered' | 'updated' | 'unchanged';
  txHash?: string;
  verifyTxHash?: string;
}

/** VerifyService pinned to what the admin expects the service to be (contract 0.4.0). */
export function verifyServiceMsg(serviceId: string, expect: { gatewayPubkey: string; url: string; policyHash: string }) {
  return {
    verify_service: {
      service_id: serviceId,
      verified: true,
      expect_gateway_pubkey: expect.gatewayPubkey.toLowerCase(),
      expect_url: expect.url,
      expect_policy_hash: expect.policyHash.toLowerCase(),
    },
  } satisfies ExecuteMsg;
}

async function signer(mnemonic: string, o: RegisterServiceOpts) {
  const wallet = await DirectSecp256k1HdWallet.fromMnemonic(mnemonic, { prefix: o.prefix });
  const [acct] = await wallet.getAccounts();
  const client = withMinFee(await SigningCosmWasmClient.createWithSigner(await cometClient(o.rpc), wallet, { gasPrice: GasPrice.fromString(o.gasPrice) }), {
    gasPrice: o.gasPrice,
    minFee: minFeeFromEnv(process.env),
  });
  return { client, address: acct!.address, pubkeyHex: bytesToHex(acct!.pubkey) };
}

async function isVerified(client: { queryContractSmart: (c: string, q: object) => Promise<unknown> }, contract: string, serviceId: string): Promise<boolean> {
  const s = (await client.queryContractSmart(contract, { service: { service_id: serviceId } })) as ServiceView | null;
  return Boolean(s?.verified);
}

export async function registerService(o: RegisterServiceOpts): Promise<RegisterServiceResult> {
  validatePolicy(o.policy);
  const hash = policyHash(o.policy);
  const serviceId = o.policy.service_id;
  const op = await signer(o.operatorMnemonic, o);
  try {
    const existing = (await op.client.queryContractSmart(o.contract, { service: { service_id: serviceId } })) as ServiceView | null;
    let res: RegisterServiceResult;
    if (!existing) {
      const r = await op.client.execute(
        op.address,
        o.contract,
        { register_service: { service_id: serviceId, gateway_pubkey: o.gatewayPubkey ?? op.pubkeyHex, policy_hash: hash, url: o.url } },
        1.5,
      );
      res = { serviceId, policyHash: hash, action: 'registered', txHash: r.transactionHash };
    } else if (existing.policy_hash !== hash || existing.url !== o.url) {
      const r = await op.client.execute(op.address, o.contract, { update_policy: { service_id: serviceId, policy_hash: hash, url: o.url } }, 1.5);
      res = { serviceId, policyHash: hash, action: 'updated', txHash: r.transactionHash };
    } else {
      res = { serviceId, policyHash: hash, action: 'unchanged' };
    }
    // An UpdatePolicy that changes the URL or gateway key clears `verified` on-chain, so read it back
    // rather than trusting the state from before this run.
    const verified = res.action === 'unchanged' ? Boolean(existing?.verified) : await isVerified(op.client, o.contract, serviceId);
    if (o.verify && !verified) {
      if (!o.adminMnemonic) throw new Error('--verify needs the contract admin mnemonic (ADMIN_MNEMONIC or DEPLOYER_MNEMONIC)');
      const admin = await signer(o.adminMnemonic, o);
      try {
        const msg = verifyServiceMsg(serviceId, { gatewayPubkey: o.gatewayPubkey ?? op.pubkeyHex, url: o.url, policyHash: hash });
        const r = await admin.client.execute(admin.address, o.contract, msg, 1.5);
        res.verifyTxHash = r.transactionHash;
      } finally {
        admin.client.disconnect();
      }
    }
    return res;
  } finally {
    op.client.disconnect();
  }
}

async function main() {
  loadEnv({ path: resolve(ROOT, process.env.PENTOS_ENV_FILE ?? '.env'), quiet: true });
  const arg = (n: string) => {
    const i = process.argv.indexOf(n);
    return i >= 0 ? process.argv[i + 1] : undefined;
  };
  const need = (n: string) => {
    const v = process.env[n];
    if (!v) throw new Error(`${n} is not set`);
    return v;
  };
  const policy = JSON.parse(readFileSync(resolve(arg('--policy') ?? resolve(ROOT, 'apps/demo/policy.json')), 'utf8')) as Policy;
  if (arg('--service-id')) policy.service_id = arg('--service-id')!;
  const r = await registerService({
    rpc: need('PENTOS_RPC'),
    contract: need('PENTOS_CONTRACT'),
    prefix: process.env.PENTOS_PREFIX ?? 'me',
    gasPrice: process.env.PENTOS_GAS_PRICE ?? '0.02umec',
    operatorMnemonic: need('OPERATOR_MNEMONIC'),
    adminMnemonic: process.env.ADMIN_MNEMONIC || process.env.DEPLOYER_MNEMONIC,
    policy,
    url: arg('--url') ?? process.env.DEMO_PUBLIC_URL ?? 'http://127.0.0.1:3000',
    gatewayPubkey: process.env.GATEWAY_PUBKEY,
    verify: process.argv.includes('--verify'),
  });
  console.log(JSON.stringify(r, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
