import { pubkeyFromPrivate } from '@pentos/shared';

export interface AttestorConfig {
  chainId: string;
  contract: string;
  prefix: string;
  rest: string;
  privateKeyHex: string;
  pubkeyHex: string;
  didSource: 'rest' | 'stub';
  /** DEV ONLY: comma-separated addresses the stub treats as verified (empty = all) */
  stubAllow?: Set<string>;
  /** attestation lifetime; capped below the contract's bind_ttl_max_secs */
  ttlSecs: number;
  host: string;
  port: number;
  corsOrigins: string[] | true;
  rateLimit: { perIpPerMin: number; perAddressPerMin: number };
}

/** Chain IDs where the DID stub must never run. */
const ME_NETWORKS = /^mechain_/;

/** Contract default bind_ttl_max_secs (7 days). */
export const BIND_TTL_MAX_SECS = 604_800;
/** Margin so a slightly-ahead attestor clock never exceeds the contract's max TTL. */
export const CLOCK_MARGIN_SECS = 300;

export function loadConfig(env: Record<string, string | undefined> = process.env): AttestorConfig {
  const need = (k: string) => {
    const v = env[k];
    if (!v) throw new Error(`${k} is required`);
    return v;
  };
  const chainId = env.PENTOS_CHAIN_ID ?? 'mechain_400-1';
  const privateKeyHex = need('ATTESTOR_PRIVATE_KEY').toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(privateKeyHex)) throw new Error('ATTESTOR_PRIVATE_KEY must be 32 bytes of hex');

  const didSource = (env.PENTOS_DID_SOURCE ?? 'rest') as 'rest' | 'stub';
  if (didSource !== 'rest' && didSource !== 'stub') throw new Error('PENTOS_DID_SOURCE must be rest or stub');
  if (didSource === 'stub' && ME_NETWORKS.test(chainId)) {
    throw new Error(`Refusing to run the DID stub on ${chainId}: ME networks must use the real DID module`);
  }

  const ttlSecs = Number(env.ATTESTOR_TTL_SECS ?? BIND_TTL_MAX_SECS - CLOCK_MARGIN_SECS);
  if (!Number.isInteger(ttlSecs) || ttlSecs <= 0 || ttlSecs > BIND_TTL_MAX_SECS) {
    throw new Error(`ATTESTOR_TTL_SECS must be 1..${BIND_TTL_MAX_SECS}`);
  }

  const cors = env.ATTESTOR_CORS_ORIGINS;
  return {
    chainId,
    contract: need('PENTOS_CONTRACT'),
    prefix: env.PENTOS_PREFIX ?? 'me',
    rest: didSource === 'rest' ? need('PENTOS_REST') : env.PENTOS_REST ?? '',
    privateKeyHex,
    pubkeyHex: pubkeyFromPrivate(privateKeyHex),
    didSource,
    stubAllow: env.PENTOS_DID_STUB_ALLOW ? new Set(env.PENTOS_DID_STUB_ALLOW.split(',').map((s) => s.trim()).filter(Boolean)) : undefined,
    ttlSecs,
    host: env.HOST ?? '0.0.0.0',
    port: Number(env.PORT ?? 8787),
    corsOrigins: !cors || cors === '*' ? true : cors.split(',').map((s) => s.trim()),
    rateLimit: {
      perIpPerMin: Number(env.ATTESTOR_RATE_IP ?? 10),
      perAddressPerMin: Number(env.ATTESTOR_RATE_ADDRESS ?? 3),
    },
  };
}
