/**
 * ME Hub chain configuration (spec 7.1). Endpoints are never hardcoded:
 * everything comes from env. Values marked [CONFIRM] in the spec have
 * defaults here that MUST be checked against the live testnet.
 */

export interface ChainConfig {
  chainId: string;
  rpc: string;
  ws: string;
  rest: string;
  prefix: string;
  denom: string;
  /** MEC decimals: 8 on ME Hub (bank denom metadata: MEC exponent 8), 6 elsewhere */
  decimals: number;
  gasPrice: string;
  contract: string;
  explorerTxUrl: string;
}

type Env = Record<string, string | undefined>;

/**
 * Default MEC decimals for a chain. ME Hub's bank metadata says 1 MEC = 10^8 umec
 * (checked on mechain_400-1); local devnets use the Cosmos default of 6.
 */
export function defaultDecimals(chainId: string): number {
  return /^mechain_/.test(chainId) ? 8 : 6;
}

export function chainFromEnv(env: Env = typeof process !== 'undefined' ? process.env : {}): ChainConfig {
  const chainId = env.PENTOS_CHAIN_ID ?? 'mechain_400-1';
  const decimals = Number(env.PENTOS_MEC_DECIMALS || defaultDecimals(chainId));
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 18) {
    throw new Error(`PENTOS_MEC_DECIMALS must be an integer 0..18, got ${env.PENTOS_MEC_DECIMALS}`);
  }
  return {
    chainId,
    rpc: env.PENTOS_RPC ?? '',
    ws: env.PENTOS_WS ?? '',
    rest: env.PENTOS_REST ?? '',
    prefix: env.PENTOS_PREFIX ?? 'me',
    denom: env.PENTOS_DENOM ?? 'umec',
    decimals,
    gasPrice: env.PENTOS_GAS_PRICE ?? '0.02umec',
    contract: env.PENTOS_CONTRACT ?? '',
    explorerTxUrl: env.PENTOS_EXPLORER_TX_URL ?? '',
  };
}

export function requireEndpoints(cfg: ChainConfig, keys: Array<'rpc' | 'ws' | 'rest' | 'contract'>): void {
  const missing = keys.filter((k) => !cfg[k]);
  if (missing.length) {
    const names = missing.map((k) => (k === 'contract' ? 'PENTOS_CONTRACT' : `PENTOS_${k.toUpperCase()}`));
    throw new Error(`Missing ${names.join(', ')} (see .env.example)`);
  }
}

/** Convert a display amount ("0.01") to base units using the configured decimals. */
export function toBaseUnits(display: string, decimals: number): bigint {
  const m = /^(\d+)(?:\.(\d+))?$/.exec(display.trim());
  if (!m) throw new Error(`invalid amount: ${display}`);
  const whole = m[1]!;
  const frac = m[2] ?? '';
  if (frac.length > decimals) throw new Error(`amount ${display} has more than ${decimals} decimals`);
  return BigInt(whole) * 10n ** BigInt(decimals) + BigInt(frac.padEnd(decimals, '0') || '0');
}

/** Convert base units to a display string using the configured decimals. */
export function fromBaseUnits(base: bigint | string, decimals: number): string {
  const v = BigInt(base);
  const scale = 10n ** BigInt(decimals);
  const whole = v / scale;
  const frac = (v % scale).toString().padStart(decimals, '0').replace(/0+$/, '');
  return frac ? `${whole}.${frac}` : whole.toString();
}

/** Keplr experimentalSuggestChain payload (spec 14). */
export function keplrChainInfo(cfg: ChainConfig) {
  const currency = { coinDenom: 'MEC', coinMinimalDenom: cfg.denom, coinDecimals: cfg.decimals };
  return {
    chainId: cfg.chainId,
    chainName: cfg.chainId === 'mechain_400-1' ? 'ME Hub Testnet' : `Pentos devnet (${cfg.chainId})`,
    rpc: cfg.rpc,
    rest: cfg.rest,
    bip44: { coinType: 118 },
    bech32Config: {
      bech32PrefixAccAddr: cfg.prefix,
      bech32PrefixAccPub: `${cfg.prefix}pub`,
      bech32PrefixValAddr: `${cfg.prefix}valoper`,
      bech32PrefixValPub: `${cfg.prefix}valoperpub`,
      bech32PrefixConsAddr: `${cfg.prefix}valcons`,
      bech32PrefixConsPub: `${cfg.prefix}valconspub`,
    },
    currencies: [currency],
    feeCurrencies: [{ ...currency, gasPriceStep: { low: 0.02, average: 0.025, high: 0.03 } }],
    stakeCurrency: currency,
    features: ['cosmwasm'],
  };
}
