/**
 * Pentos relayer (spec 10): submits agent-signed PaySigned intents and pays the gas.
 *
 *   RELAYER_MNEMONIC=... PENTOS_RPC=... PENTOS_CONTRACT=me1... pnpm --filter @pentos/relayer start
 *   Local devnet: PENTOS_ENV_FILE=../../.env.devnet pnpm --filter @pentos/relayer start
 */
import { config as loadEnv } from 'dotenv';
import { resolve } from 'node:path';
import { loadConfig } from './config';
import { CosmJsPayChain } from './chain';
import { Relayer } from './relay';
import { buildServer } from './server';

if (process.env.PENTOS_ENV_FILE) loadEnv({ path: resolve(process.env.PENTOS_ENV_FILE) });
else loadEnv();

const config = loadConfig();
const chain = await CosmJsPayChain.connect(config);
const relayer = new Relayer({
  chain,
  chainId: config.chainId,
  contract: config.contract,
  prefix: config.prefix,
  gasPrice: config.gasPrice,
  minFee: config.minFee,
  gasMultiplier: config.gasMultiplier,
  maxQueuedPerAgent: config.rateLimit.perAgentQueued,
  txTimeoutMs: config.txTimeoutMs,
  rpcTimeoutMs: config.rpcTimeoutMs,
  alertBelow: config.alertBelow,
  keepAbove: config.keepAbove,
  budget: config.budget,
  minAmount: config.minAmount,
  allowSelfPay: config.allowSelfPay,
});
const server = await buildServer({
  relayer,
  corsOrigins: config.corsOrigins,
  perIpPerMin: config.rateLimit.perIpPerMin,
  trustProxy: config.trustProxy,
});

const balance = await chain.balance();
if (balance < config.keepAbove) {
  server.log.warn({ balance: balance.toString(), relayer: chain.address }, 'relayer float below 5 MEC: fund it before the demo');
}
await server.listen({ host: config.host, port: config.port });
// periodic float check (spec 10 step 5), so the alert fires even when no pay can succeed
const stopMonitor = relayer.startBalanceMonitor(config.balanceCheckMs);
server.log.info(
  {
    chain_id: config.chainId,
    contract: config.contract,
    relayer: chain.address,
    balance: balance.toString(),
    min_amount: config.minAmount.toString(),
    budget: config.budget,
    trust_proxy: config.trustProxy,
  },
  'relayer ready',
);

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => {
    stopMonitor();
    server.close().finally(() => {
      chain.disconnect();
      process.exit(0);
    });
  });
}
