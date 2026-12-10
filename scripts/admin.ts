/**
 * Contract admin tools (contract 0.4.0).
 *
 *   PENTOS_ENV_FILE=.env.testnet pnpm admin report <id>
 *   PENTOS_ENV_FILE=.env.testnet pnpm admin void-report <id>
 *   PENTOS_ENV_FILE=.env.testnet pnpm admin allow-rebind <did_hash> <address>
 *   PENTOS_ENV_FILE=.env.testnet pnpm admin unbind <did_hash>
 *   PENTOS_ENV_FILE=.env.testnet pnpm admin verify-service <service_id> [--unverify]
 *
 * Signs with ADMIN_MNEMONIC, else DEPLOYER_MNEMONIC (the contract admin).
 * `report` only reads. `verify-service` reads the service first and pins the
 * gateway key, URL and policy hash it printed, so a change made after the
 * read makes the verify fail with ServiceChanged instead of verifying it.
 */
import { config as loadEnv } from 'dotenv';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { SigningCosmWasmClient } from '@cosmjs/cosmwasm-stargate';
import { DirectSecp256k1HdWallet } from '@cosmjs/proto-signing';
import { GasPrice } from '@cosmjs/stargate';
import { parseContractError, type ExecuteMsg, type ReportView, type ServiceView, withMinFee, minFeeFromEnv, cometClient } from '@pentos/shared';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const USAGE = `usage:
  pnpm admin report <id>
  pnpm admin void-report <id>
  pnpm admin allow-rebind <did_hash> <address>
  pnpm admin unbind <did_hash>
  pnpm admin verify-service <service_id> [--unverify]`;

export type AdminCommand =
  | { kind: 'query'; msg: { report: { id: number } } }
  | { kind: 'execute'; msg: ExecuteMsg }
  | { kind: 'verify'; serviceId: string; verified: boolean };

function reportId(raw: string | undefined): number {
  if (!raw || !/^[0-9]{1,15}$/.test(raw) || Number(raw) < 1) throw new Error(`report id must be a positive integer\n${USAGE}`);
  return Number(raw);
}

function didHash(raw: string | undefined): string {
  if (!raw || !/^[0-9a-fA-F]{64}$/.test(raw)) throw new Error(`did_hash must be 64 hex characters\n${USAGE}`);
  return raw.toLowerCase();
}

/** Parse argv (after the script name) into one admin action. Pure, for tests. */
export function parseAdminArgs(argv: string[]): AdminCommand {
  const [cmd, a, b] = argv;
  switch (cmd) {
    case 'report':
      return { kind: 'query', msg: { report: { id: reportId(a) } } };
    case 'void-report':
      return { kind: 'execute', msg: { void_report: { id: reportId(a) } } };
    case 'allow-rebind':
      if (!b) throw new Error(`allow-rebind needs <did_hash> <address>\n${USAGE}`);
      return { kind: 'execute', msg: { allow_rebind: { did_hash: didHash(a), addr: b } } };
    case 'unbind':
      return { kind: 'execute', msg: { unbind: { did_hash: didHash(a) } } };
    case 'verify-service':
      if (!a) throw new Error(`verify-service needs <service_id>\n${USAGE}`);
      return { kind: 'verify', serviceId: a, verified: !argv.includes('--unverify') };
    default:
      throw new Error(USAGE);
  }
}

async function main() {
  loadEnv({ path: resolve(ROOT, process.env.PENTOS_ENV_FILE ?? '.env'), quiet: true });
  const need = (n: string) => {
    const v = process.env[n];
    if (!v) throw new Error(`${n} is not set`);
    return v;
  };
  const command = parseAdminArgs(process.argv.slice(2));
  const rpc = need('PENTOS_RPC');
  const contract = need('PENTOS_CONTRACT');

  if (command.kind === 'query') {
    const { CosmWasmClient } = await import('@cosmjs/cosmwasm-stargate');
    const client = await CosmWasmClient.create(await cometClient(rpc));
    try {
      const r = (await client.queryContractSmart(contract, command.msg)) as ReportView | null;
      console.log(JSON.stringify(r, null, 2));
      if (!r) process.exitCode = 1;
    } finally {
      client.disconnect();
    }
    return;
  }

  const mnemonic = process.env.ADMIN_MNEMONIC || process.env.DEPLOYER_MNEMONIC;
  if (!mnemonic) throw new Error('ADMIN_MNEMONIC (or DEPLOYER_MNEMONIC) is not set');
  const wallet = await DirectSecp256k1HdWallet.fromMnemonic(mnemonic, { prefix: process.env.PENTOS_PREFIX ?? 'me' });
  const [acct] = await wallet.getAccounts();
  const gasPrice = process.env.PENTOS_GAS_PRICE ?? '0.02umec';
  const client = withMinFee(await SigningCosmWasmClient.createWithSigner(await cometClient(rpc), wallet, { gasPrice: GasPrice.fromString(gasPrice) }), {
    gasPrice,
    minFee: minFeeFromEnv(process.env),
  });
  try {
    let msg: ExecuteMsg;
    if (command.kind === 'verify') {
      const svc = (await client.queryContractSmart(contract, { service: { service_id: command.serviceId } })) as ServiceView | null;
      if (!svc) throw new Error(`no service ${command.serviceId}`);
      console.error(`verifying ${command.serviceId} as it is now:\n${JSON.stringify(svc, null, 2)}`);
      msg = {
        verify_service: {
          service_id: command.serviceId,
          verified: command.verified,
          expect_gateway_pubkey: svc.gateway_pubkey,
          expect_url: svc.url,
          expect_policy_hash: svc.policy_hash,
        },
      };
    } else {
      msg = command.msg;
    }
    const r = await client.execute(acct!.address, contract, msg, 1.5);
    const events = r.events.filter((e) => e.type.startsWith('wasm-')).map((e) => ({ type: e.type, attributes: e.attributes }));
    console.log(JSON.stringify({ txHash: r.transactionHash, height: r.height, events }, null, 2));
  } catch (e) {
    const name = parseContractError(String((e as Error).message));
    if (name) console.error(`contract refused: ${name}`);
    throw e;
  } finally {
    client.disconnect();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => {
    console.error((e as Error).message ?? e);
    process.exit(1);
  });
}
