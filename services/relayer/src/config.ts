import { GasPrice } from '@cosmjs/stargate';
import { defaultDecimals, minFeeFromEnv, toBaseUnits } from '@pentos/shared';
import { DEFAULT_BUDGET, type BudgetLimits } from './budget';

export interface RelayerConfig {
  chainId: string;
  rpc: string;
  contract: string;
  prefix: string;
  denom: string;
  decimals: number;
  gasPrice: string;
  /** flat fee floor in base units (ME Hub: 10000) */
  minFee: bigint;
  /** fee = simulated gas x this x gas price (ME SDK policy: 1.5) */
  gasMultiplier: number;
  mnemonic: string;
  host: string;
  port: number;
  corsOrigins: string[] | true;
  /** reverse-proxy hops to trust for the client IP (0 = ignore X-Forwarded-For) */
  trustProxy: number;
  rateLimit: { perIpPerMin: number; perAgentQueued: number };
  /** per-principal and per-agent gas budgets (audit S4) */
  budget: BudgetLimits;
  /** smallest payment relayed, in base units */
  minAmount: bigint;
  /** relay payments to the paying human's own owner address */
  allowSelfPay: boolean;
  /** warn in the logs below this many base units (spec 10: 1 MEC) */
  alertBelow: bigint;
  /** recommended float (spec 10: 5 MEC), logged at boot */
  keepAbove: bigint;
  txTimeoutMs: number;
  rpcTimeoutMs: number;
  balanceCheckMs: number;
}

/** Parse a CORS origin list. In production an explicit value is required ("*" is allowed when set on purpose). */
export function parseCors(name: string, env: Record<string, string | undefined>): string[] | true {
  const raw = env[name]?.trim();
  if (!raw) {
    if (env.NODE_ENV === 'production') {
      throw new Error(`${name} is required when NODE_ENV=production (a comma-separated origin list, or "*" to allow any origin on purpose)`);
    }
    return true;
  }
  if (raw === '*') return true;
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

/** Hop count for Fastify's trustProxy: unset, "0", "false" = off; "1", "2", ... = trust that many proxies. */
export function parseTrustProxy(raw: string | undefined): number {
  if (raw === undefined || raw === '' || raw === 'false') return 0;
  const n = raw === 'true' ? 1 : Number(raw);
  if (!Number.isInteger(n) || n < 0 || n > 10) throw new Error('TRUST_PROXY must be a hop count 0..10');
  return n;
}

function int(env: Record<string, string | undefined>, k: string, def: number, min = 0): number {
  const raw = env[k];
  if (raw === undefined || raw === '') return def;
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < min) throw new Error(`${k} must be an integer >= ${min}`);
  return n;
}

function port(env: Record<string, string | undefined>, def: number): number {
  const n = int(env, 'PORT', def, 0);
  if (n > 65535) throw new Error('PORT must be 0..65535');
  return n;
}

function float(env: Record<string, string | undefined>, k: string, def: number, min: number, max: number): number {
  const raw = env[k];
  if (raw === undefined || raw === '') return def;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < min || n > max) throw new Error(`${k} must be a number ${min}..${max}`);
  return n;
}

/** A MEC amount from env (display units, e.g. "0.5"), in base units. */
function mecAmount(env: Record<string, string | undefined>, k: string, def: bigint, decimals: number): bigint {
  const raw = env[k];
  if (raw === undefined || raw === '') return def;
  try {
    return toBaseUnits(raw, decimals);
  } catch {
    throw new Error(`${k} must be a MEC amount like 0.5`);
  }
}

export function loadConfig(env: Record<string, string | undefined> = process.env): RelayerConfig {
  const need = (k: string) => {
    const v = env[k];
    if (!v) throw new Error(`${k} is required`);
    return v;
  };
  const decimals = Number(env.PENTOS_MEC_DECIMALS || defaultDecimals(env.PENTOS_CHAIN_ID ?? 'mechain_400-1'));
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 18) throw new Error('PENTOS_MEC_DECIMALS must be 0..18');
  const gasPrice = env.PENTOS_GAS_PRICE ?? '0.02umec';
  GasPrice.fromString(gasPrice); // validate
  const one = 10n ** BigInt(decimals);
  const minAmountRaw = env.RELAYER_MIN_AMOUNT ?? '1000';
  if (!/^[0-9]{1,39}$/.test(minAmountRaw)) throw new Error('RELAYER_MIN_AMOUNT must be a base-unit integer');
  return {
    chainId: env.PENTOS_CHAIN_ID ?? 'mechain_400-1',
    rpc: need('PENTOS_RPC'),
    contract: need('PENTOS_CONTRACT'),
    prefix: env.PENTOS_PREFIX ?? 'me',
    denom: env.PENTOS_DENOM ?? 'umec',
    decimals,
    gasPrice,
    minFee: minFeeFromEnv(env),
    gasMultiplier: float(env, 'RELAYER_GAS_MULTIPLIER', 1.5, 1, 5),
    mnemonic: need('RELAYER_MNEMONIC'),
    host: env.HOST ?? '0.0.0.0',
    port: port(env, 8788),
    corsOrigins: parseCors('RELAYER_CORS_ORIGINS', env),
    trustProxy: parseTrustProxy(env.RELAYER_TRUST_PROXY ?? env.TRUST_PROXY),
    rateLimit: {
      // the demo swarm sends 50 pays from one host at once
      perIpPerMin: int(env, 'RELAYER_RATE_IP', 600, 1),
      perAgentQueued: int(env, 'RELAYER_MAX_QUEUED_PER_AGENT', 5, 1),
    },
    budget: {
      windowMs: int(env, 'RELAYER_BUDGET_WINDOW_SECS', DEFAULT_BUDGET.windowMs / 1000, 1) * 1000,
      principalMaxTxs: int(env, 'RELAYER_PRINCIPAL_MAX_TXS', DEFAULT_BUDGET.principalMaxTxs, 1),
      principalMaxGas: int(env, 'RELAYER_PRINCIPAL_MAX_GAS', DEFAULT_BUDGET.principalMaxGas, 1),
      agentMaxTxs: int(env, 'RELAYER_AGENT_MAX_TXS', DEFAULT_BUDGET.agentMaxTxs, 1),
      agentMaxGas: int(env, 'RELAYER_AGENT_MAX_GAS', DEFAULT_BUDGET.agentMaxGas, 1),
    },
    minAmount: BigInt(minAmountRaw),
    allowSelfPay: env.RELAYER_ALLOW_SELF_PAY === '1' || env.RELAYER_ALLOW_SELF_PAY === 'true',
    alertBelow: mecAmount(env, 'RELAYER_ALERT_BELOW_MEC', one, decimals),
    keepAbove: mecAmount(env, 'RELAYER_KEEP_ABOVE_MEC', 5n * one, decimals),
    txTimeoutMs: int(env, 'RELAYER_TX_TIMEOUT_MS', 30_000, 1),
    rpcTimeoutMs: int(env, 'RELAYER_RPC_TIMEOUT_MS', 10_000, 1),
    balanceCheckMs: int(env, 'RELAYER_BALANCE_CHECK_MS', 60_000, 1_000),
  };
}
