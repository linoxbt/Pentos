import { GasPrice } from '@cosmjs/stargate';

export interface RelayerConfig {
  chainId: string;
  rpc: string;
  contract: string;
  prefix: string;
  denom: string;
  decimals: number;
  gasPrice: string;
  /** fee = simulated gas x this x gas price (ME SDK policy: 1.5) */
  gasMultiplier: number;
  mnemonic: string;
  host: string;
  port: number;
  corsOrigins: string[] | true;
  rateLimit: { perIpPerMin: number; perAgentQueued: number };
  /** warn in the logs below this many base units (spec 10: 1 MEC) */
  alertBelow: bigint;
  /** recommended float (spec 10: 5 MEC), logged at boot */
  keepAbove: bigint;
  txTimeoutMs: number;
}

export function loadConfig(env: Record<string, string | undefined> = process.env): RelayerConfig {
  const need = (k: string) => {
    const v = env[k];
    if (!v) throw new Error(`${k} is required`);
    return v;
  };
  const decimals = Number(env.PENTOS_MEC_DECIMALS ?? 6);
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 18) throw new Error('PENTOS_MEC_DECIMALS must be 0..18');
  const gasPrice = env.PENTOS_GAS_PRICE ?? '0.02umec';
  GasPrice.fromString(gasPrice); // validate
  const one = 10n ** BigInt(decimals);
  const cors = env.RELAYER_CORS_ORIGINS;
  return {
    chainId: env.PENTOS_CHAIN_ID ?? 'mechain_400-1',
    rpc: need('PENTOS_RPC'),
    contract: need('PENTOS_CONTRACT'),
    prefix: env.PENTOS_PREFIX ?? 'me',
    denom: env.PENTOS_DENOM ?? 'umec',
    decimals,
    gasPrice,
    gasMultiplier: Number(env.RELAYER_GAS_MULTIPLIER ?? 1.5),
    mnemonic: need('RELAYER_MNEMONIC'),
    host: env.HOST ?? '0.0.0.0',
    port: Number(env.PORT ?? 8788),
    corsOrigins: !cors || cors === '*' ? true : cors.split(',').map((s) => s.trim()),
    rateLimit: {
      // the demo swarm sends 50 pays from one host at once
      perIpPerMin: Number(env.RELAYER_RATE_IP ?? 600),
      perAgentQueued: Number(env.RELAYER_MAX_QUEUED_PER_AGENT ?? 5),
    },
    alertBelow: one,
    keepAbove: 5n * one,
    txTimeoutMs: Number(env.RELAYER_TX_TIMEOUT_MS ?? 30_000),
  };
}
