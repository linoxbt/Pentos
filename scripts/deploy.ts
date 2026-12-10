/**
 * Upload + instantiate on ME Hub with CosmJS (spec 20, steps 3 and 5).
 *
 *   pnpm chain:hello    # M0 smoke test: upload, instantiate, execute once, query
 *   pnpm chain:deploy   # upload + instantiate pentos, write deployments/testnet.json and .env
 *   pnpm devnet:deploy  # same against the local devnet (.env.devnet, deployments/devnet.json)
 *
 * Optional: --wasm <path> to override artifacts/<name>.wasm (optimizer output).
 *
 * Needs in .env: PENTOS_RPC, DEPLOYER_MNEMONIC, and for pentos also
 * ATTESTOR_PRIVATE_KEY or ATTESTOR_PUBKEY_HEX (and optionally ADMIN_ADDRESS).
 */
import { createHash } from 'node:crypto';
import { config as loadEnv } from 'dotenv';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SigningCosmWasmClient } from '@cosmjs/cosmwasm-stargate';
import { DirectSecp256k1HdWallet } from '@cosmjs/proto-signing';
import { GasPrice } from '@cosmjs/stargate';
import { chainFromEnv, pubkeyFromPrivate, requireEndpoints, type InstantiateMsg, withMinFee, minFeeFromEnv, cometClient } from '@pentos/shared';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
/** PENTOS_ENV_FILE=.env.devnet selects the local devnet; default is .env (ME Hub testnet). */
const ENV_FILE = resolve(ROOT, process.env.PENTOS_ENV_FILE ?? '.env');
loadEnv({ path: ENV_FILE });
/**
 * deployments/<network>.json: the ME Hub testnet is "testnet", the local devnet is
 * "devnet", and any other chain gets its own file named after its chain id, so a
 * second network (another ME chain id, a mainnet) never overwrites the devnet record.
 */
function networkName(chainId: string): string {
  if (chainId === 'mechain_400-1') return 'testnet';
  if (/^pentos-devnet(-\d+)?$/.test(chainId)) return 'devnet';
  const slug = chainId.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  if (!slug) throw new Error(`cannot name a deployment file after chain id "${chainId}"`);
  return slug;
}
const NETWORK = networkName(process.env.PENTOS_CHAIN_ID ?? 'mechain_400-1');
const DEPLOYMENTS = resolve(ROOT, `deployments/${NETWORK}.json`);
/** Optimizer output first; raw Rust 1.78 build as the fallback (also passes cosmwasm-check). */
const WASM_CANDIDATES = (name: string) => [
  resolve(ROOT, `artifacts/${name}.wasm`),
  resolve(ROOT, `target/wasm32-unknown-unknown/release/${name}.wasm`),
];
/** ME SDK fee policy: gas limit = simulated x 1.5 (spec 7.1). */
const GAS_MULTIPLIER = 1.5;

type Target = 'hello' | 'pentos';

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

function need(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`${name} is not set (see .env.example)`);
  return v;
}

function txLink(hash: string): string {
  const base = process.env.PENTOS_EXPLORER_TX_URL;
  return base ? `${base}${hash}` : hash;
}

function readDeployments(): Record<string, any> {
  return existsSync(DEPLOYMENTS) ? JSON.parse(readFileSync(DEPLOYMENTS, 'utf8')) : {};
}

function writeDeployments(update: Record<string, unknown>): void {
  mkdirSync(dirname(DEPLOYMENTS), { recursive: true });
  const next = { ...readDeployments(), ...update, updated_at: new Date().toISOString() };
  writeFileSync(DEPLOYMENTS, JSON.stringify(next, null, 2) + '\n');
}

function upsertEnv(values: Record<string, string>): void {
  let text = existsSync(ENV_FILE) ? readFileSync(ENV_FILE, 'utf8') : '';
  for (const [k, v] of Object.entries(values)) {
    const line = `${k}=${v}`;
    const re = new RegExp(`^${k}=.*$`, 'm');
    text = re.test(text) ? text.replace(re, line) : `${text.replace(/\n?$/, '\n')}${line}\n`;
  }
  writeFileSync(ENV_FILE, text);
}

function attestorPubkeyBase64(): string {
  const hex = process.env.ATTESTOR_PUBKEY_HEX || pubkeyFromPrivate(need('ATTESTOR_PRIVATE_KEY'));
  if (!/^0[23][0-9a-f]{64}$/i.test(hex)) throw new Error('attestor pubkey must be 33-byte compressed hex');
  return Buffer.from(hex, 'hex').toString('base64');
}

async function main(): Promise<void> {
  const target = process.argv[2] as Target;
  if (target !== 'hello' && target !== 'pentos') {
    throw new Error('usage: tsx scripts/deploy.ts <hello|pentos> [--wasm path] [--code-id N [--store-tx HASH]]');
  }
  const cfg = chainFromEnv();
  requireEndpoints(cfg, ['rpc']);

  const explicit = arg('--wasm');
  const wasmPath = explicit ? resolve(ROOT, explicit) : WASM_CANDIDATES(target).find((p) => existsSync(p));
  if (!wasmPath || !existsSync(wasmPath)) {
    throw new Error(`no ${target}.wasm found. Run "pnpm build:contract" (optimizer) or "pnpm build:wasm".`);
  }
  const wasm = readFileSync(wasmPath);

  const wallet = await DirectSecp256k1HdWallet.fromMnemonic(need('DEPLOYER_MNEMONIC'), { prefix: cfg.prefix });
  const [account] = await wallet.getAccounts();
  if (!account) throw new Error('no account derived from DEPLOYER_MNEMONIC');
  const sender = account.address;

  // [CONFIRM] If ME Hub uses a non-standard account type, CosmJS needs a custom
  // accountParser here. Log one raw account query in week 1 and adjust.
  const client = withMinFee(
    await SigningCosmWasmClient.createWithSigner(await cometClient(cfg.rpc), wallet, { gasPrice: GasPrice.fromString(cfg.gasPrice) }),
    { gasPrice: cfg.gasPrice, minFee: minFeeFromEnv(process.env, cfg.chainId) },
  );
  const chainId = await client.getChainId();
  if (chainId !== cfg.chainId) throw new Error(`RPC is on ${chainId}, expected ${cfg.chainId}`);
  const balance = await client.getBalance(sender, cfg.denom);
  console.log(`deployer ${sender} on ${chainId}: ${balance.amount} ${balance.denom}`);
  if (!arg('--code-id')) console.log(`uploading ${wasmPath} (${wasm.length} bytes)...`);

  // --code-id N reuses code already on chain (a big upload can fail at a flaky RPC gateway
  // after the store went through); its checksum must match the wasm given here.
  const reuse = arg('--code-id');
  let upload: { codeId: number; transactionHash: string };
  if (reuse) {
    const codeId = Number(reuse);
    if (!Number.isSafeInteger(codeId) || codeId <= 0) throw new Error('--code-id must be a positive integer');
    const details = await client.getCodeDetails(codeId);
    const local = createHash('sha256').update(wasm).digest('hex');
    if (details.checksum.toLowerCase() !== local) {
      throw new Error(`code ${codeId} on chain has checksum ${details.checksum}, but ${wasmPath} is ${local}`);
    }
    upload = { codeId, transactionHash: arg('--store-tx') ?? '' };
    console.log(`  reusing code_id ${codeId} (checksum matches ${wasmPath})`);
  } else {
    upload = await client.upload(sender, wasm, GAS_MULTIPLIER, `pentos ${target}`);
    console.log(`  code_id ${upload.codeId}  store tx ${txLink(upload.transactionHash)}`);
  }

  if (target === 'hello') {
    const inst = await client.instantiate(sender, upload.codeId, { count: 0 }, 'pentos-hello', GAS_MULTIPLIER);
    console.log(`  contract ${inst.contractAddress}  instantiate tx ${txLink(inst.transactionHash)}`);
    const exec = await client.execute(sender, inst.contractAddress, { increment: {} }, GAS_MULTIPLIER);
    console.log(`  increment tx ${txLink(exec.transactionHash)}`);
    const res = (await client.queryContractSmart(inst.contractAddress, { get_count: {} })) as { count: number };
    if (res.count !== 1) throw new Error(`smoke test failed: expected count 1, got ${res.count}`);
    console.log(`M0 smoke test passed: upload, instantiate, execute and query all work on ${chainId}.`);
    writeDeployments({
      chain_id: chainId,
      hello: {
        code_id: upload.codeId,
        contract: inst.contractAddress,
        txs: { store: upload.transactionHash, instantiate: inst.transactionHash, execute: exec.transactionHash },
      },
    });
    return;
  }

  const admin = process.env.ADMIN_ADDRESS || sender;
  // fixed for the life of the contract: receipts are indexed by it
  const epochSecs = Number(process.env.PENTOS_EPOCH_SECS || 600);
  if (!Number.isInteger(epochSecs) || epochSecs < 10) throw new Error('PENTOS_EPOCH_SECS must be an integer >= 10');
  const msg: InstantiateMsg = {
    admin,
    attestor_pubkey: attestorPubkeyBase64(),
    denom: cfg.denom,
    epoch_secs: epochSecs,
    bind_ttl_max_secs: 604_800,
    max_agents_per_principal: 100,
  };
  const inst = await client.instantiate(sender, upload.codeId, msg, 'pentos-v1', GAS_MULTIPLIER, { admin });
  console.log(`  contract ${inst.contractAddress}  instantiate tx ${txLink(inst.transactionHash)}`);

  const prev = readDeployments().pentos ?? {};
  writeDeployments({
    chain_id: chainId,
    pentos: {
      code_id: upload.codeId,
      contract: inst.contractAddress,
      admin,
      instantiate_msg: msg,
      // Run records for the submission: add one tx hash per message type as the demo runs.
      txs: { ...(prev.txs ?? {}), ...(upload.transactionHash ? { store: upload.transactionHash } : {}), instantiate: inst.transactionHash },
    },
  });
  upsertEnv({ PENTOS_CONTRACT: inst.contractAddress, PENTOS_CODE_ID: String(upload.codeId), PENTOS_EPOCH_SECS: String(epochSecs) });
  console.log(`wrote ${DEPLOYMENTS} and PENTOS_CONTRACT / PENTOS_CODE_ID / PENTOS_EPOCH_SECS to ${ENV_FILE}`);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
