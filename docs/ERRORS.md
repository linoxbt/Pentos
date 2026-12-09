# Pentos gateway errors

Every refusal is `application/json` (spec 11.8) and also carries the code in the `X-Pentos-Error` header, so HEAD requests can read it:

```json
{ "error": "human_quota_exhausted", "remaining": 0, "resets_at": 1764288000,
  "principal": "a1b2c3d4", "agent": "02ab...", "docs": ".../ERRORS.md#human_quota_exhausted" }
```

`principal` is the first 8 hex characters of the human's `did_hash`. `agent` is the first 16 characters of the agent pubkey. The SDK turns these into `PentosError { status, code, remaining, resetsAt }`.

| HTTP | error | Meaning | What the agent can do |
|---|---|---|---|
| 401 | <a id="missing_headers"></a>`missing_headers` | One of `X-Pentos-Agent`, `-Ts`, `-Nonce`, `-Sig` is absent | Use `PentosAgent.fetch` |
| 401 | <a id="stale_request"></a>`stale_request` | `|now - ts| > 60 s` | Fix the clock |
| 401 | <a id="bad_signature"></a>`bad_signature` | Malformed header, or the signature does not cover this service, method, path+query, body bytes, ts and nonce | Sign the exact bytes sent; do not let middleware rewrite the body |
| 401 | <a id="replayed"></a>`replayed` | The nonce was used in the last 120 s | Send a fresh nonce (the SDK does) |
| 401 | <a id="unknown_agent"></a>`unknown_agent` | The pubkey is not registered on-chain | Register it in the console |
| 401 | <a id="revoked"></a>`revoked` | The human revoked this agent | Stop |
| 401 | <a id="expired"></a>`expired` | The agent's expiry passed | Renew in the console |
| 401 | <a id="epoch"></a>`epoch` | The human pressed Revoke all | Stop |
| 403 | <a id="principal_unbound"></a>`principal_unbound` | The human's ME ID binding expired or is missing | Refresh the binding |
| 403 | <a id="scope_denied"></a>`scope_denied` | The agent lacks the route's scope | Ask the human for the scope |
| 403 | <a id="low_reputation"></a>`low_reputation` | The human's reputation is below the policy's `min_reputation` | — |
| 404 | <a id="route_not_in_policy"></a>`route_not_in_policy` | Method and path are not in the policy | Check `/.well-known/pentos.json` |
| 429 | <a id="human_quota_exhausted"></a>`human_quota_exhausted` | All of this human's agents together used the window's units | Wait until `resets_at` |
| 429 | <a id="agent_quota_exhausted"></a>`agent_quota_exhausted` | This agent used its own units | Wait, or use another agent of the same human |
| 503 | <a id="registry_unavailable"></a>`registry_unavailable` | The gateway cannot read the chain and fails closed | Retry later |

## Contract errors worth knowing

The contract's error names are listed in `CONTRACT_ERRORS` (`packages/shared/src/types.ts`); `parseContractError` pulls them out of tx logs. These need a note:

| error | Meaning |
|---|---|
| <a id="NonPayable"></a>`NonPayable` | Funds were attached to a message other than `Deposit` or `PostBond`. Send it without funds. |
| <a id="EmptyBatch"></a>`EmptyBatch` | `RegisterAgents` with no agents (`BatchTooLarge` is only for more than 50). |
| <a id="InvalidSignature"></a>`InvalidSignature` | Also returned for high-S signatures (s > n/2) and for a `RegisterAgents` entry whose `sig` is not the agent key's signature over `pentos/reg/v1\|chain_id\|contract\|owner\|agent_pubkey` (see `signedNewAgent` in `@pentos/shared`). |
| <a id="DidAlreadyBound"></a>`DidAlreadyBound` | The DID belongs to another address whose binding is live or lapsed less than 1 day ago. After that grace day, a fresh attestation lets a new address take the DID; the old address is detached (its agents report `unbound`, its vault and bond stay withdrawable by it). The admin can also free a DID at once with `Unbind`. |
| <a id="HumanCapExceeded"></a>`HumanCapExceeded` | Also what every payment gets until the human calls `SetHumanCap`: the shared daily cap starts at 0 on purpose. |
| <a id="FutureEpoch"></a>`FutureEpoch` | `SubmitReceipt` for the epoch still in progress or a later one; only closed epochs (`epoch < now / epoch_secs`) are accepted. |
| <a id="InvalidField"></a>`InvalidField` | Shape or range check; the field is named, e.g. `expiry` (agent expiry must be within 365 days, a pay intent within 1 day), `humans` (receipt needs `1 <= humans <= total_units`), `url` (https, or http only for `localhost` / `127.0.0.1`), `bind_ttl_max_secs` (1..=604800), `max_agents_per_principal` (1..=1000). |
| <a id="InvalidMigration"></a>`InvalidMigration` | `migrate` refused: the stored cw2 name is not `crates.io:pentos`, or the stored version is newer than the code. |
