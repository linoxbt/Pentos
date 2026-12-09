/**
 * Pentos attestor (spec 9). Small, stateless, open source.
 *
 *   ATTESTOR_PRIVATE_KEY=... PENTOS_CONTRACT=me1... PENTOS_REST=https://... pnpm --filter @pentos/attestor start
 *
 * Local devnet (no DID module): PENTOS_ENV_FILE=../../.env.devnet with PENTOS_DID_SOURCE=stub and PENTOS_DID_STUB=1.
 */
import { config as loadEnv } from 'dotenv';
import { resolve } from 'node:path';
import { loadConfig } from './config';
import { RestMeIdSource, StubMeIdSource } from './meid';
import { buildServer } from './server';

if (process.env.PENTOS_ENV_FILE) loadEnv({ path: resolve(process.env.PENTOS_ENV_FILE) });
else loadEnv();

const config = loadConfig();
const meid = config.didSource === 'stub' ? new StubMeIdSource(config.stubAllow) : new RestMeIdSource(config.rest);
const app = await buildServer({ config, meid });

if (config.didSource === 'stub') {
  app.log.warn({ chain_id: config.chainId }, 'DID STUB ACTIVE: dev-only, every address is treated as a verified human');
}
await app.listen({ host: config.host, port: config.port });
app.log.info(
  {
    chain_id: config.chainId,
    contract: config.contract,
    attestor_pubkey: config.pubkeyHex,
    allowed_did_statuses: [...config.policy.allowedStatuses],
    min_kyc_level: config.policy.minKycLevel,
    sub_account_lookup: config.subAccountLookup,
    trust_proxy: config.trustProxy,
  },
  'attestor ready',
);

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => {
    app.close().finally(() => process.exit(0));
  });
}
