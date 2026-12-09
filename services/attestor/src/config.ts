import { pubkeyFromPrivate } from '@pentos/shared';
import { normalizeKycLevel, normalizeStatus, type MeIdPolicy } from './meid';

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
  /** reverse-proxy hops to trust for the client IP (0 = ignore X-Forwarded-For) */
  trustProxy: number;
  rateLimit: { perIpPerMin: number; perAddressPerMin: number };
  /** which ME IDs may bind (audit S6) */
  policy: MeIdPolicy;
  /** fall back to getMeIdBySubAccount when the address has no ME ID of its own (spec 7.2) */
  subAccountLookup: boolean;
}

/** Chain IDs where the DID stub must never run. */
const ME_NETWORKS = /^mechain_/;

/** Contract default bind_ttl_max_secs (7 days). */
export const BIND_TTL_MAX_SECS = 604_800;
/** Margin so a slightly-ahead attestor clock never exceeds the contract's max TTL. */
export const CLOCK_MARGIN_SECS = 300;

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

/** Hop count for trustProxy: unset, "0", "false" = off; "1", "2", ... = trust that many proxies. */
export function parseTrustProxy(raw: string | undefined): number {
  if (raw === undefined || raw === '' || raw === 'false') return 0;
  const n = raw === 'true' ? 1 : Number(raw);
  if (!Number.isInteger(n) || n < 0 || n > 10) throw new Error('TRUST_PROXY must be a hop count 0..10');
  return n;
}

function int(env: Record<string, string | undefined>, k: string, def: number, min: number, max = Number.MAX_SAFE_INTEGER): number {
  const raw = env[k];
  if (raw === undefined || raw === '') return def;
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < min || n > max) throw new Error(`${k} must be an integer ${min}..${max}`);
  return n;
}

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
  if (didSource === 'stub') {
    // two independent switches: a non-ME chain id AND an explicit opt-in
    if (ME_NETWORKS.test(chainId)) {
      throw new Error(`Refusing to run the DID stub on ${chainId}: ME networks must use the real DID module`);
    }
    if (env.PENTOS_DID_STUB !== '1') {
      throw new Error('Refusing to run the DID stub without PENTOS_DID_STUB=1 (dev only: it treats every address as a verified human)');
    }
  }

  const ttlSecs = Number(env.ATTESTOR_TTL_SECS ?? BIND_TTL_MAX_SECS - CLOCK_MARGIN_SECS);
  if (!Number.isInteger(ttlSecs) || ttlSecs <= 0 || ttlSecs > BIND_TTL_MAX_SECS) {
    throw new Error(`ATTESTOR_TTL_SECS must be 1..${BIND_TTL_MAX_SECS}`);
  }

  const statuses = (env.ATTESTOR_ALLOWED_DID_STATUSES ?? 'DID_STATUS_ACTIVE')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map(normalizeStatus);
  if (!statuses.length) throw new Error('ATTESTOR_ALLOWED_DID_STATUSES must list at least one status');
  let minKycLevel: number;
  try {
    minKycLevel = normalizeKycLevel(env.ATTESTOR_MIN_KYC_LEVEL ?? '0');
  } catch {
    throw new Error('ATTESTOR_MIN_KYC_LEVEL must be 0..5 or a KycLevel name (KYC_LEVEL_TWO)');
  }
  if (minKycLevel > 5) throw new Error('ATTESTOR_MIN_KYC_LEVEL must be 0..5');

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
    port: int(env, 'PORT', 8787, 0, 65535),
    corsOrigins: parseCors('ATTESTOR_CORS_ORIGINS', env),
    trustProxy: parseTrustProxy(env.ATTESTOR_TRUST_PROXY ?? env.TRUST_PROXY),
    rateLimit: {
      perIpPerMin: int(env, 'ATTESTOR_RATE_IP', 10, 1),
      perAddressPerMin: int(env, 'ATTESTOR_RATE_ADDRESS', 3, 1),
    },
    policy: { allowedStatuses: new Set(statuses), minKycLevel },
    subAccountLookup: env.ATTESTOR_SUBACCOUNT_LOOKUP !== '0',
  };
}
