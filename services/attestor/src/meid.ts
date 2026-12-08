/**
 * ME ID lookup. Mirrors meta-earth-js-sdk's IdentityApi exactly (the npm
 * package was unpublished in Feb 2026; its getMeIdByAddress is a thin wrapper
 * over this REST call):
 *
 *   GET {REST}/metaearth/did/did?address={address}
 *   GET {REST}/metaearth/kyc/QuerySubAccountDidResponse?sub_account={eth}
 *
 * A response without `info.did`, or an error whose message contains
 * "DID not found" / "failed to get DID by sub-account", means no ME ID.
 */

export interface MeIdInfo {
  did: string;
  address: string;
  status: string;
  kycLevel: string;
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

const MISSING_ME_ID_MESSAGES = ['DID not found', 'failed to get DID by sub-account'];

type RawInfo = {
  did?: string;
  address?: string;
  status?: string;
  kycLevel?: string;
  kyc_level?: string;
  subAccount?: string;
  sub_account?: string;
};

function normalize(data: { info?: RawInfo | null } | null | undefined): MeIdLookupResult {
  const info = data?.info;
  if (!info?.did) return { hasMeId: false, info: null };
  return {
    hasMeId: true,
    info: {
      did: info.did,
      address: info.address ?? '',
      status: info.status ?? '',
      kycLevel: info.kycLevel ?? info.kyc_level ?? '',
      subAccount: info.subAccount ?? info.sub_account ?? '',
    },
  };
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

  private async get(path: string, params: Record<string, string>): Promise<MeIdLookupResult> {
    const url = new URL(path, this.rest.endsWith('/') ? this.rest : `${this.rest}/`);
    // URL(path) with a leading slash drops any base path; rebuild to keep it.
    const base = new URL(this.rest);
    url.pathname = `${base.pathname.replace(/\/$/, '')}${path}`;
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);

    let res: Response;
    try {
      res = await this.fetchImpl(url, { signal: AbortSignal.timeout(this.timeoutMs), headers: { accept: 'application/json' } });
    } catch (err) {
      throw new MeIdLookupError(`DID module unreachable: ${(err as Error).message}`);
    }
    const text = await res.text();
    let body: any = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      /* non-JSON error page */
    }
    if (!res.ok) {
      const message = typeof body?.message === 'string' ? body.message : text;
      if (MISSING_ME_ID_MESSAGES.some((m) => message.includes(m))) return { hasMeId: false, info: null };
      throw new MeIdLookupError(`DID module returned ${res.status}`, res.status);
    }
    return normalize(body);
  }
}

/**
 * DEV ONLY. The local devnet has no DID module, so this stub gives every
 * address (or only the allowlisted ones) a deterministic DID. It refuses to
 * run against ME Hub chain IDs; see config.ts.
 */
export class StubMeIdSource implements MeIdSource {
  readonly kind = 'stub' as const;

  constructor(private readonly allow?: ReadonlySet<string>) {}

  async getMeIdByAddress(address: string): Promise<MeIdLookupResult> {
    if (this.allow && !this.allow.has(address)) return { hasMeId: false, info: null };
    return {
      hasMeId: true,
      info: { did: `did:me:devnet:${address}`, address, status: 'active', kycLevel: 'stub', subAccount: '' },
    };
  }

  async getMeIdBySubAccount(): Promise<MeIdLookupResult> {
    return { hasMeId: false, info: null };
  }
}
