# @pentos/attestor

Reads ME ID from the DID module and signs short-lived bind attestations, which the contract verifies in `BindPrincipal` (spec 9).

| Endpoint | Response |
|---|---|
| `POST /v1/attest {address}` | `200 {address, did_hash, expiry, sig, attestor_pubkey, chain_id, contract, did_source, me_id_via}`; `400 invalid_address`, `403 me_id_inactive` / `me_id_kyc_insufficient`, `404 no_me_id`, `429 rate_limited`, `502 me_id_lookup_failed` / `meid_unexpected_response` / `meid_address_mismatch` |
| `GET /v1/pubkey` | `{attestor_pubkey, attestor_pubkey_base64}` (must match the contract config) |
| `GET /healthz` | `{ok, chain_id, contract, did_source}` |

**ME ID lookup.** `meta-earth-js-sdk` is unpublished from npm (checked 2026-12-09), so the attestor calls the REST endpoints its `IdentityApi` wraps: `GET {PENTOS_REST}/metaearth/did/did?address=`, and, when the address has no ME ID of its own, `GET {PENTOS_REST}/metaearth/kyc/QuerySubAccountDidResponse?sub_account=` with the address and its `0x` form (ETH-derived sub-accounts, spec 7.2). The response parser accepts the documented `DidInfo` shapes (camelCase or snake_case, enum names or numbers) and rejects anything else with `502 meid_unexpected_response`. If the DID module fails or can't be reached, it returns `502` and signs nothing.

**Policy.** The DID must be `DID_STATUS_ACTIVE` (a missing status is the proto default, inactive), its `address` must be the queried address (or its `subAccount` the queried sub-account), and its `kycLevel` must be at least `ATTESTOR_MIN_KYC_LEVEL`. The spec only requires that an ME ID exists, so the default minimum is `0`; KycLevel is the chain enum `KYC_LEVEL_NONE=0 .. KYC_LEVEL_FIVE=5`, and which level ME calls "advanced" is unconfirmed (check with the probe below before raising it).

**Probe.** `pnpm --filter @pentos/attestor probe:meid me1... --rest https://<lcd>` prints the raw DID module responses, the parsed result and the attestor's decision, so the shapes can be checked against the live chain.

**Expiry.** `now + 7 days − 5 min`. The margin keeps a slightly fast clock from exceeding the contract's `bind_ttl_max_secs`.

**Privacy.** It logs only `{address, did_hash, expiry}`. The raw DID never appears in logs or responses, and a test enforces this.

**Rate limits.** 10 per minute per IP and 3 per minute per (IP, address). `X-Forwarded-For` is ignored unless `ATTESTOR_TRUST_PROXY` (hop count) is set.

**Config.** `ATTESTOR_ALLOWED_DID_STATUSES` (default `DID_STATUS_ACTIVE`), `ATTESTOR_MIN_KYC_LEVEL` (default `0`), `ATTESTOR_SUBACCOUNT_LOOKUP` (default on, `0` disables), `ATTESTOR_TRUST_PROXY` (default `0`), `ATTESTOR_CORS_ORIGINS` (required when `NODE_ENV=production`; `*` allowed if set on purpose).

**Dev only.** `PENTOS_DID_SOURCE=stub` plus `PENTOS_DID_STUB=1` gives addresses a deterministic, active DID on the local devnet, which has no DID module. The stub refuses to run on any `mechain_*` chain ID or without the flag.

```bash
pnpm --filter @pentos/attestor test   # unit tests
pnpm --filter @pentos/attestor e2e    # real BindPrincipal on the local devnet
PENTOS_ENV_FILE=../../.env.devnet PENTOS_DID_STUB=1 pnpm --filter @pentos/attestor start
```
