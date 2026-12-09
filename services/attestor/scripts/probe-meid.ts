/**
 * Probe the ME Hub DID module for one address and show exactly what the
 * attestor would see: the raw HTTP responses, the parsed result, and the
 * decision under the configured policy. Read-only; signs nothing.
 *
 *   pnpm --filter @pentos/attestor probe:meid me1... [--rest https://<lcd>] [--min-kyc 2] [--no-sub-account]
 *   PENTOS_REST=https://<lcd> pnpm --filter @pentos/attestor probe:meid me1...
 *
 * Use it to confirm the response shapes in src/meid.ts against the live chain.
 */
import { config as loadEnv } from 'dotenv';
import { resolve } from 'node:path';
import { isValidAddress } from '../src/attest';
import {
  DEFAULT_POLICY,
  lookupMeId,
  normalizeKycLevel,
  normalizeStatus,
  parseMeIdResponse,
  RestMeIdSource,
  subAccountForms,
  type MeIdPolicy,
} from '../src/meid';

if (process.env.PENTOS_ENV_FILE) loadEnv({ path: resolve(process.env.PENTOS_ENV_FILE), quiet: true });

const args = process.argv.slice(2);
const flag = (name: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const VALUE_FLAGS = new Set(['--rest', '--prefix', '--min-kyc', '--statuses']);
const address = args.find((a, i) => !a.startsWith('--') && !VALUE_FLAGS.has(args[i - 1] ?? ''));
const rest = flag('--rest') ?? process.env.PENTOS_REST;
const prefix = flag('--prefix') ?? process.env.PENTOS_PREFIX ?? 'me';
if (!address || !rest) {
  console.error('usage: probe-meid <me1...> [--rest <lcd url>] [--prefix me] [--min-kyc N] [--statuses A,B] [--no-sub-account]');
  process.exit(2);
}
if (!isValidAddress(address, prefix)) console.warn(`warning: ${address} is not a valid ${prefix}1 bech32 address; the attestor would answer 400`);

const policy: MeIdPolicy = {
  allowedStatuses: new Set(
    (flag('--statuses') ?? process.env.ATTESTOR_ALLOWED_DID_STATUSES ?? [...DEFAULT_POLICY.allowedStatuses].join(','))
      .split(',')
      .filter(Boolean)
      .map(normalizeStatus),
  ),
  minKycLevel: normalizeKycLevel(flag('--min-kyc') ?? process.env.ATTESTOR_MIN_KYC_LEVEL ?? '0'),
};
const source = new RestMeIdSource(rest, fetch, 10_000);

async function raw(label: string, url: URL) {
  console.log(`\n== ${label}\nGET ${url.href}`);
  try {
    const res = await fetch(url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(10_000) });
    const text = await res.text();
    console.log(`HTTP ${res.status} ${res.headers.get('content-type') ?? ''}`);
    console.log(text.length > 4000 ? `${text.slice(0, 4000)}... (${text.length} bytes)` : text);
    if (res.ok) {
      try {
        console.log('parsed:', JSON.stringify(parseMeIdResponse(JSON.parse(text)), null, 2));
      } catch (e) {
        console.log(`parse: REJECTED (${(e as Error).message})`);
      }
    }
  } catch (e) {
    console.log(`request failed: ${(e as Error).message}`);
  }
}

await raw('getMeIdByAddress', source.url('/metaearth/did/did', { address }));
if (!args.includes('--no-sub-account')) {
  for (const form of subAccountForms(address)) {
    await raw(`getMeIdBySubAccount (${form})`, source.url('/metaearth/kyc/QuerySubAccountDidResponse', { sub_account: form }));
  }
}

console.log('\n== attestor decision');
console.log(`policy: statuses=${[...policy.allowedStatuses].join(',')} min_kyc_level=${policy.minKycLevel}`);
try {
  const d = await lookupMeId(source, address, { subAccounts: !args.includes('--no-sub-account'), policy });
  // the raw DID is printed above by design (this is a local diagnostic); the decision shows only the outcome
  console.log(JSON.stringify(d.ok ? { ok: true, via: d.via } : d, null, 2));
} catch (e) {
  console.log(`lookup error (the attestor would answer 502): ${(e as Error).name}: ${(e as Error).message}`);
}
