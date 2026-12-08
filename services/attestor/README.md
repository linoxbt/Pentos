# @pentos/attestor

Reads ME ID from the DID module and signs short-lived bind attestations, which the contract verifies in `BindPrincipal` (spec 9).

| Endpoint | Response |
|---|---|
| `POST /v1/attest {address}` | `200 {address, did_hash, expiry, sig, attestor_pubkey, chain_id, contract, did_source}`; `400 invalid_address`, `404 no_me_id`, `429 rate_limited`, `502 me_id_lookup_failed` |
| `GET /v1/pubkey` | `{attestor_pubkey, attestor_pubkey_base64}` (must match the contract config) |
| `GET /healthz` | `{ok, chain_id, contract, did_source}` |

**ME ID lookup.** It calls `GET {PENTOS_REST}/metaearth/did/did?address=`, matching `meta-earth-js-sdk`'s `getMeIdByAddress` (the npm package was unpublished in Feb 2026). If the DID module fails or can't be reached, it returns `502` and signs nothing.

**Expiry.** `now + 7 days − 5 min`. The margin keeps a slightly fast clock from exceeding the contract's `bind_ttl_max_secs`.

**Privacy.** It logs only `{address, did_hash, expiry}`. The raw DID never appears in logs or responses, and a test enforces this.

**Rate limits.** 10 per minute per IP and 3 per minute per address.

**Dev only.** `PENTOS_DID_SOURCE=stub` gives addresses a deterministic DID on the local devnet, which has no DID module. The stub refuses to run on any `mechain_*` chain ID.

```bash
pnpm --filter @pentos/attestor test   # unit tests
pnpm --filter @pentos/attestor e2e    # real BindPrincipal on the local devnet
PENTOS_ENV_FILE=../../.env.devnet pnpm --filter @pentos/attestor start
```
