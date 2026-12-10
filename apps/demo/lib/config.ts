import { defaultDecimals, minFeeFromEnv, type ChainConfig } from '@pentos/shared';
import { explorerTxUrl } from './explorer';

/**
 * Public console config. Every NEXT_PUBLIC_* value is referenced literally so
 * Next inlines it into the browser bundle.
 */
export interface ConsoleConfig {
  chain: ChainConfig;
  gasPrice: string;
  minFee: bigint;
  attestorUrl: string;
  services: string[];
  explorerTx: string;
  devSigner: boolean;
}

const ME_HUB = /^mechain_/;

export function readConfig(e: Record<string, string | undefined> = {
  chainId: process.env.NEXT_PUBLIC_PENTOS_CHAIN_ID,
  rpc: process.env.NEXT_PUBLIC_PENTOS_RPC,
  rest: process.env.NEXT_PUBLIC_PENTOS_REST,
  prefix: process.env.NEXT_PUBLIC_PENTOS_PREFIX,
  denom: process.env.NEXT_PUBLIC_PENTOS_DENOM,
  decimals: process.env.NEXT_PUBLIC_PENTOS_MEC_DECIMALS,
  gasPrice: process.env.NEXT_PUBLIC_PENTOS_GAS_PRICE,
  contract: process.env.NEXT_PUBLIC_PENTOS_CONTRACT,
  attestorUrl: process.env.NEXT_PUBLIC_PENTOS_ATTESTOR_URL,
  services: process.env.NEXT_PUBLIC_PENTOS_SERVICES,
  explorerTx: process.env.NEXT_PUBLIC_PENTOS_EXPLORER_TX,
  devSigner: process.env.NEXT_PUBLIC_PENTOS_DEV_SIGNER,
  minFee: process.env.NEXT_PUBLIC_PENTOS_MIN_FEE,
}): ConsoleConfig {
  const chainId = e.chainId || 'mechain_400-1';
  return {
    chain: {
      chainId,
      rpc: e.rpc || '',
      ws: '',
      rest: e.rest || '',
      prefix: e.prefix || 'me',
      denom: e.denom || 'umec',
      decimals: Number(e.decimals || defaultDecimals(chainId)),
      gasPrice: e.gasPrice || '0.02umec',
      contract: e.contract || '',
      explorerTxUrl: e.explorerTx || '',
    },
    gasPrice: e.gasPrice || '0.02umec',
    /** flat fee floor in base units (ME Hub refuses fees under 10000 umec) */
    minFee: minFeeFromEnv({ PENTOS_MIN_FEE: e.minFee }, chainId),
    attestorUrl: (e.attestorUrl || '').replace(/\/$/, ''),
    // empty = this same origin, which serves TicketDrop's gateway routes
    services: (e.services || (typeof window !== 'undefined' ? window.location.origin : ''))
      .split(',')
      .map((s) => s.trim().replace(/\/$/, ''))
      .filter(Boolean),
    explorerTx: e.explorerTx || '',
    // a mnemonic in a web page is for throwaway devnet keys only
    devSigner: e.devSigner === '1' && !ME_HUB.test(chainId),
  };
}

export const config = readConfig();

export function txLink(hash: string, cfg: ConsoleConfig = config): string | null {
  if (cfg.explorerTx) return explorerTxUrl(cfg.explorerTx, hash);
  if (cfg.chain.rest) return `${cfg.chain.rest.replace(/\/$/, '')}/cosmos/tx/v1beta1/txs/${hash}`;
  return null;
}
