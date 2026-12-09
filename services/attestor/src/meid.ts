/**
 * ME ID lookup (spec 7.2, 9).
 *
 * meta-earth-js-sdk: `npm view meta-earth-js-sdk` on 2026-12-09 answers
 * "E404 Unpublished on 2026-02-12T07:18:34.585Z", so the SDK cannot be installed
 * and the spec's "SDK first, REST fallback" collapses to REST only. This module
 * mirrors the SDK's IdentityApi from its source (github.com/openmetaearth/
 * meta-earth-js-sdk @ a56f3e9, 2026-09-14, src/api/identity.ts), which is a thin
 * wrapper over these REST calls on the Hub's LCD:
 *
 *   getMeIdByAddress(address)        GET {REST}/metaearth/did/did?address={address}
 *   getMeIdBySubAccount(subAccount)  GET {REST}/metaearth/kyc/QuerySubAccountDidResponse?sub_account={sub}
 *
 * Both return `{ info: DidInfo | null }` (proto metaearth.did.DidInfo):
 *   { did, address, pubkey, status: DidStatus, regionId, kycLevel: KycLevel, subAccount }
 *   DidStatus: DID_STATUS_INACTIVE = 0, DID_STATUS_ACTIVE = 1
 *   KycLevel:  KYC_LEVEL_NONE = 0, KYC_LEVEL_ONE = 1 ... KYC_LEVEL_FIVE = 5
 * gRPC-gateway may emit enums as names or numbers, fields in camelCase or
 * snake_case, and omits default values (so a missing status means INACTIVE and
 * a missing kycLevel means NONE). An error whose message contains "DID not
 * found" / "failed to get DID by sub-account" means no ME ID.
 *
 * Anything else is rejected as an unexpected response (fail closed). Run
 * `pnpm --filter @pentos/attestor probe:meid <me1...>` against the live REST
 * endpoint to check these shapes.
 */
import { bech32 } from 'bech32';

export interface MeIdInfo {
  did: string;
  address: string;
  pubkey: string;
  /** normalised enum name, e.g. DID_STATUS_ACTIVE */
  status: string;
  /** 0 (KYC_LEVEL_NONE) .. 5 (KYC_LEVEL_FIVE) */
  kycLevel: number;
  regionId: string;
  subAccount: string;
}

export type MeIdLookupResult = { hasMeId: true; info: MeIdInfo } | { hasMeId: false; info: null };

export interface MeIdSource {
  readonly kind: 'rest' | 'stub';
  getMeIdByAddress(address: string): Promise<MeIdLookupResult>;
  getMeIdBySubAccount(subAccount: string): Promise<MeIdLookupResult>;
}

export class MeIdLookupError extends Error {
  constructor(message: string, readonly status?: number) {
    super(message);
    this.name = 'MeIdLookupError';
  }
}

/** The DID module answered with a shape we do not know. Never attest on it. */
export class MeIdUnexpectedResponse extends MeIdLookupError {
  constructor(message: string) {
    super(message);
    this.name = 'MeIdUnexpectedResponse';
  }
}

const MISSING_ME_ID_MESSAGES = ['DID not found', 'failed to get DID by sub-account'];
const NONE: MeIdLookupResult = { hasMeId: false, info: null };

const KYC_NAMES = ['NONE', 'ONE', 'TWO', 'THREE', 'FOUR', 'FIVE'];
const STATUS_NAMES = ['DID_STATUS_INACTIVE', 'DID_STATUS_ACTIVE'];

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** DidStatus as a name: 1 / "1" / "active" / "DID_STATUS_ACTIVE" -> DID_STATUS_ACTIVE. */
export function normalizeStatus(v: unknown): string {
  if (v === undefined || v === null || v === '') return 'DID_STATUS_INACTIVE'; // proto3 default
  if (typeof v === 'number' || (typeof v === 'string' && /^\d+$/.test(v))) {
    return STATUS_NAMES[Number(v)] ?? `DID_STATUS_${Number(v)}`;
  }
  if (typeof v !== 'string') throw new MeIdUnexpectedResponse(`status has type ${typeof v}`);
  const s = v.trim().toUpperCase();
  return s.startsWith('DID_STATUS_') ? s : `DID_STATUS_${s}`;
}

/** KycLevel as a number: 2 / "2" / "KYC_LEVEL_TWO" / "two" -> 2. Unknown names are an error. */
export function normalizeKycLevel(v: unknown): number {
  if (v === undefined || v === null || v === '') return 0; // proto3 default: KYC_LEVEL_NONE
  if (typeof v === 'number' && Number.isInteger(v) && v >= 0) return v;
  if (typeof v === 'string') {
    const s = v.trim().toUpperCase();
    if (/^\d+$/.test(s)) return Number(s);
    const i = KYC_NAMES.indexOf(s.replace(/^KYC_LEVEL_/, ''));
    if (i >= 0) return i;
  }
  throw new MeIdUnexpectedResponse(`unknown kycLevel ${JSON.stringify(v).slice(0, 40)}`);
}

function str(info: Record<string, unknown>, ...keys: string[]): string {
  for (const k of keys) {
    const v = info[k];
    if (v === undefined || v === null) continue;
    if (typeof v !== 'string') throw new MeIdUnexpectedResponse(`${k} has type ${typeof v}`);
    return v;
  }
  return '';
}

/**
 * Parse a DID module response. Accepts `{info: DidInfo|null}`, `{}` (gateway
 * omitting a null info) and the SDK's normalised `{hasMeId, info}`; throws
 * MeIdUnexpectedResponse for anything else.
 */
export function parseMeIdResponse(body: unknown): MeIdLookupResult {
  if (!isObj(body)) throw new MeIdUnexpectedResponse(`expected a JSON object, got ${body === null ? 'null' : typeof body}`);
  if ('hasMeId' in body) {
    if (typeof body.hasMeId !== 'boolean') throw new MeIdUnexpectedResponse('hasMeId is not a boolean');
    if (!body.hasMeId) return NONE;
  } else if (!('info' in body)) {
    if (Object.keys(body).length === 0) return NONE;
    throw new MeIdUnexpectedResponse(`no "info" field (keys: ${Object.keys(body).slice(0, 5).join(',')})`);
  }
  const info = body.info;
  if (info === null || info === undefined) {
    if (body.hasMeId === true) throw new MeIdUnexpectedResponse('hasMeId without info');
    return NONE;
  }
  if (!isObj(info)) throw new MeIdUnexpectedResponse('info is not an object');
  const did = str(info, 'did');
  if (!did) {
    if (body.hasMeId === true) throw new MeIdUnexpectedResponse('hasMeId without a did');
    return NONE; // the SDK's rule: no did, no ME ID
  }
  return {
    hasMeId: true,
    info: {
      did,
      address: str(info, 'address'),
      pubkey: str(info, 'pubkey'),
      status: normalizeStatus(info.status),
      kycLevel: normalizeKycLevel(info.kycLevel ?? info.kyc_level),
      regionId: str(info, 'regionId', 'region_id'),
      subAccount: str(info, 'subAccount', 'sub_account'),
    },
  };
}

export interface MeIdPolicy {
  /** normalised DidStatus names that may bind (default: DID_STATUS_ACTIVE) */
  allowedStatuses: ReadonlySet<string>;
  /** minimum KycLevel (default 0: the spec only requires that an ME ID exists) */
  minKycLevel: number;
}

export const DEFAULT_POLICY: MeIdPolicy = { allowedStatuses: new Set(['DID_STATUS_ACTIVE']), minKycLevel: 0 };

export type MeIdDecision =
  | { ok: true; did: string; via: 'address' | 'sub_account' }
  | { ok: false; status: 403 | 404 | 502; reason: string; extra?: Record<string, unknown> };

/** Is this ME ID allowed to bind `address`? Checks the address binding, status and KYC level (audit S6). */
export function evaluateMeId(
  r: MeIdLookupResult,
  queried: { address: string; via: 'address' | 'sub_account'; subAccountForms?: string[] },
  policy: MeIdPolicy = DEFAULT_POLICY,
): MeIdDecision {
  if (!r.hasMeId) return { ok: false, status: 404, reason: 'no_me_id' };
  const info = r.info;
  const lower = (s: string) => s.trim().toLowerCase();
  if (queried.via === 'address') {
    if (lower(info.address) !== lower(queried.address)) return { ok: false, status: 502, reason: 'meid_address_mismatch' };
  } else {
    const forms = (queried.subAccountForms ?? [queried.address]).map(lower);
    if (!forms.includes(lower(info.subAccount))) return { ok: false, status: 502, reason: 'meid_address_mismatch' };
  }
  if (!policy.allowedStatuses.has(info.status)) {
    return { ok: false, status: 403, reason: 'me_id_inactive', extra: { did_status: info.status } };
  }
  if (info.kycLevel < policy.minKycLevel) {
    return { ok: false, status: 403, reason: 'me_id_kyc_insufficient', extra: { kyc_level: info.kycLevel, min_kyc_level: policy.minKycLevel } };
  }
  return { ok: true, did: info.did, via: queried.via };
}

export class RestMeIdSource implements MeIdSource {
  readonly kind = 'rest' as const;

  constructor(
    private readonly rest: string,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly timeoutMs = 5_000,
  ) {
    if (!rest) throw new Error('PENTOS_REST is required for the REST ME ID source');
  }

  getMeIdByAddress(address: string): Promise<MeIdLookupResult> {
    return this.get('/metaearth/did/did', { address });
  }

  getMeIdBySubAccount(subAccount: string): Promise<MeIdLookupResult> {
    return this.get('/metaearth/kyc/QuerySubAccountDidResponse', { sub_account: subAccount });
  }

  /** The URL for a lookup (used by the probe script too). Keeps any base path of PENTOS_REST. */
  url(path: string, params: Record<string, string>): URL {
    const base = new URL(this.rest);
    const url = new URL(base.href);
    url.pathname = `${base.pathname.replace(/\/$/, '')}${path}`;
    url.search = '';
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
    return url;
  }

  private async get(path: string, params: Record<string, string>): Promise<MeIdLookupResult> {
    const url = this.url(path, params);
    let res: Response;
    try {
      res = await this.fetchImpl(url, { signal: AbortSignal.timeout(this.timeoutMs), headers: { accept: 'application/json' } });
    } catch (err) {
      throw new MeIdLookupError(`DID module unreachable: ${(err as Error).message}`);
    }
    const text = await res.text();
    let body: unknown = undefined;
    let json = true;
    try {
      body = text ? JSON.parse(text) : undefined;
    } catch {
      json = false; // non-JSON error page
    }
    if (!res.ok) {
      const message = isObj(body) && typeof body.message === 'string' ? body.message : text;
      if (MISSING_ME_ID_MESSAGES.some((m) => message.includes(m))) return NONE;
      throw new MeIdLookupError(`DID module returned ${res.status}`, res.status);
    }
    if (!json || body === undefined) throw new MeIdUnexpectedResponse('DID module returned a non-JSON 200');
    return parseMeIdResponse(body);
  }
}

/**
 * DEV ONLY. The local devnet has no DID module, so this stub gives every
 * address (or only the allowlisted ones) a deterministic, active DID. It needs
 * PENTOS_DID_STUB=1 and refuses ME Hub chain IDs; see config.ts.
 */
export class StubMeIdSource implements MeIdSource {
  readonly kind = 'stub' as const;

  constructor(private readonly allow?: ReadonlySet<string>) {}

  async getMeIdByAddress(address: string): Promise<MeIdLookupResult> {
    if (this.allow && !this.allow.has(address)) return NONE;
    return {
      hasMeId: true,
      info: { did: `did:me:devnet:${address}`, address, pubkey: '', status: 'DID_STATUS_ACTIVE', kycLevel: 5, regionId: '', subAccount: '' },
    };
  }

  async getMeIdBySubAccount(): Promise<MeIdLookupResult> {
    return NONE;
  }
}

/**
 * The address forms an ETH-derived sub-account may be registered under: the
 * me1 address itself and, for 20-byte accounts, the same bytes as 0x hex.
 */
export function subAccountForms(address: string): string[] {
  const forms = [address];
  try {
    const bytes = bech32.fromWords(bech32.decode(address, 90).words);
    if (bytes.length === 20) forms.push(`0x${Buffer.from(bytes).toString('hex')}`);
  } catch {
    /* validated by the caller */
  }
  return forms;
}

/**
 * Spec 7.2: look the address up as a main account; when it has no ME ID, try it
 * as an ETH-derived sub-account bound to one (getMeIdBySubAccount). Then apply
 * the policy (address binding, status, KYC level). Throws MeIdLookupError when
 * the DID module fails or answers with an unknown shape.
 */
export async function lookupMeId(
  source: MeIdSource,
  address: string,
  o: { subAccounts?: boolean; policy?: MeIdPolicy } = {},
): Promise<MeIdDecision> {
  const policy = o.policy ?? DEFAULT_POLICY;
  const direct = await source.getMeIdByAddress(address);
  if (direct.hasMeId || o.subAccounts === false) return evaluateMeId(direct, { address, via: 'address' }, policy);
  const forms = subAccountForms(address);
  for (const form of forms) {
    const r = await source.getMeIdBySubAccount(form);
    if (r.hasMeId) return evaluateMeId(r, { address, via: 'sub_account', subAccountForms: forms }, policy);
  }
  return { ok: false, status: 404, reason: 'no_me_id' };
}
