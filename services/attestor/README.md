# @pentos/attestor

Reads ME ID from the DID module and signs short-lived bind attestations, which the contract verifies in `BindPrincipal` (spec 9).

Status: tested with unit tests and on the local CosmWasm devnet (wasmd with ME Hub settings), which has no DID module, so only the stub path has run end to end. The live ME ID lookup has not been tested against a real chain: ME has not published a testnet endpoint yet. Run the probe below once one exists.

| Endpoint | Response |
|---|---|
| `POST /v1/attest {address}` | `200 {address, did_hash, expiry, sig, attestor_pubkey, chain_id, contract, did_source, me_id_via}`; `400 invalid_address`, `403 me_id_inactive` / `me_id_kyc_insufficient`, `404 no_me_id`, `429 rate_limited`, `502 me_id_lookup_failed` / `meid_unexpected_response` / `meid_address_mismatch` |
| `GET /v1/pubkey` | `{attestor_pubkey, attestor_pubkey_base64}` (must match the contract config) |
| `GET /healthz` | `{ok, chain_id, contract, did_source}` |

**ME ID lookup.** `meta-earth-js-sdk` is unpublished from npm (`npm view` answers E404, unpublished on 2026-02-12; checked 2026-12-09), so the attestor calls the REST endpoints its `IdentityApi` wraps: `GET {PENTOS_REST}/metaearth/did/did?address=`, and, when the address has no ME ID of its own, `GET {PENTOS_REST}/metaearth/kyc/QuerySubAccountDidResponse?sub_account=` with the address and its `0x` form (ETH-derived sub-accounts, spec 7.2). The response parser accepts the documented `DidInfo` shapes (camelCase or snake_case, enum names or numbers) and rejects anything else with `502 meid_unexpected_response`. If the DID module fails or can't be reached, it returns `502` and signs nothing.

**Policy.** The DID must be `DID_STATUS_ACTIVE` (a missing status is the proto default, inactive), its `address` must be the queried address (or its `subAccount` the queried sub-account), and its `kycLevel` must be at least `ATTESTOR_MIN_KYC_LEVEL`. The spec only requires that an ME ID exists, so the default minimum is `0`; KycLevel is the chain enum `KYC_LEVEL_NONE=0 .. KYC_LEVEL_FIVE=5`, and which level ME calls "advanced" is unconfirmed (check with the probe below before raising it).

**Probe.** `pnpm --filter @pentos/attestor probe:meid me1... --rest https://<lcd>` prints the raw DID module responses, the parsed result and the attestor's decision, so the shapes can be checked against the live chain.

**Expiry.** `now + ATTESTOR_TTL_SECS`, by default `now + 7 days − 5 min` (`ATTESTOR_TTL_SECS` must be 1..604800). The margin keeps a slightly fast clock from exceeding the contract's default `bind_ttl_max_secs`; if the contract's `bind_ttl_max_secs` is set lower, set `ATTESTOR_TTL_SECS` below it.

**Privacy.** It logs only `{address, did_hash, expiry}`. The raw DID never appears in logs or responses, and a test enforces this.

**Rate limits.** 10 per minute per IP (`ATTESTOR_RATE_IP`) and 3 per minute per (IP, address) (`ATTESTOR_RATE_ADDRESS`); keyed by the pair so nobody can use up another person's address limit. Over a limit: `429 {reason: "rate_limited", retry_after}`. `X-Forwarded-For` is ignored unless `ATTESTOR_TRUST_PROXY` (hop count 0..10, falls back to `TRUST_PROXY`) is set.

**Config.** Required: `ATTESTOR_PRIVATE_KEY` (32-byte hex, `pnpm keygen`), `PENTOS_CONTRACT`, and `PENTOS_REST` with the default `PENTOS_DID_SOURCE=rest`. Optional: `PENTOS_CHAIN_ID` (default `mechain_400-1`), `PENTOS_PREFIX` (default `me`), `ATTESTOR_ALLOWED_DID_STATUSES` (default `DID_STATUS_ACTIVE`), `ATTESTOR_MIN_KYC_LEVEL` (default `0`; `0..5` or a `KYC_LEVEL_*` name), `ATTESTOR_SUBACCOUNT_LOOKUP` (default on, `0` disables), `ATTESTOR_TTL_SECS`, `ATTESTOR_RATE_IP` (default `10`), `ATTESTOR_RATE_ADDRESS` (default `3`), `ATTESTOR_TRUST_PROXY` (default `TRUST_PROXY`, else `0`), `ATTESTOR_CORS_ORIGINS` (required when `NODE_ENV=production`; `*` allowed if set on purpose), `HOST` (default `0.0.0.0`), `PORT` (default `8787`), `LOG_LEVEL` (default `info`). `PENTOS_ENV_FILE` points it at an env file; otherwise it reads `.env` in the working directory. The same names are in the root `.env.example`.

**Dev only.** `PENTOS_DID_SOURCE=stub` plus `PENTOS_DID_STUB=1` gives addresses a deterministic, active DID on the local devnet, which has no DID module (`PENTOS_DID_STUB_ALLOW` limits it to a comma-separated list of addresses). The stub refuses to run on any `mechain_*` chain ID or without the flag, and logs a warning at start.

```bash
pnpm --filter @pentos/attestor test   # unit tests
pnpm --filter @pentos/attestor e2e    # real BindPrincipal on the local devnet
PENTOS_ENV_FILE=../../.env.devnet PENTOS_DID_STUB=1 pnpm --filter @pentos/attestor start
```
