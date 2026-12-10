# Pentos gateway errors

Every refusal from the gateway pipeline is `application/json` (spec 11.8) and also carries the code in the `X-Pentos-Error` header, so HEAD requests can read it:

```json
{ "error": "human_quota_exhausted", "remaining": 0, "resets_at": 1764288000,
  "principal": "a1b2c3d4", "agent": "02ab...", "docs": ".../ERRORS.md#human_quota_exhausted" }
```

`principal` is the first 8 hex characters of the human's `did_hash`. `agent` is the first 16 characters of the agent pubkey. Every response also carries `x-request-id` (the caller's, if it is short and plain, otherwise a new one), which matches `req_id` in the gateway's logs. The SDK turns these into `PentosError { status, code, remaining, resetsAt }`. The codes are in `GATEWAY_ERRORS` (`packages/shared/src/types.ts`).

| HTTP | error | Meaning | What the agent can do |
|---|---|---|---|
| 400 | <a id="non_canonical_path"></a>`non_canonical_path` | The path is not in canonical origin form: absolute-form or `//` target, dot segment, backslash, a `#` anywhere in the target, a character outside RFC 3986 path characters (`;`, space, `|`, `^`, `"`, non-ASCII, a malformed `%`), or a percent-escape that a router decodes (letters, digits, `-._~`, `/`, `\\`). The policy match and the framework's routing could disagree on it | Send the plain path; percent-encode other characters |
| 401 | <a id="missing_headers"></a>`missing_headers` | One of `X-Pentos-Agent`, `-Ts`, `-Nonce`, `-Sig` is absent | Use `PentosAgent.fetch` |
| 401 | <a id="stale_request"></a>`stale_request` | `\|now - ts\| > 60 s` (`freshnessSecs`) | Fix the clock |
| 401 | <a id="bad_signature"></a>`bad_signature` | Malformed header (pubkey, 32-hex nonce, 128-hex sig), or the signature does not cover this service, method, path+query, body bytes, ts and nonce | Sign the exact bytes sent; do not let middleware rewrite the body |
| 401 | <a id="unknown_agent"></a>`unknown_agent` | The pubkey is not registered on-chain. Checked before the nonce is claimed, so it never uses up a nonce | Register it in the console |
| 401 | <a id="replayed"></a>`replayed` | The nonce was already used within its lifetime (default 126 s: 2 x freshness + 5 s skew + 1) | Send a fresh nonce (the SDK does) |
| 401 | <a id="revoked"></a>`revoked` | The human revoked this agent | Stop |
| 401 | <a id="expired"></a>`expired` | The agent's expiry passed | Renew in the console |
| 401 | <a id="epoch"></a>`epoch` | The human pressed Revoke all, or the owner was detached from its DID (re-bound elsewhere or unbound by the admin). Refused even when `require_bound` is off | Stop |
| 403 | <a id="principal_unbound"></a>`principal_unbound` | The human's ME ID binding expired (the attestation lapsed). Only when the policy has `require_bound`; a detached owner gets `epoch` instead | Refresh the binding |
| 403 | <a id="scope_denied"></a>`scope_denied` | The agent lacks the route's scope. Three within 60 s file a `Report` (at most one per agent per 10 minutes) | Ask the human for the scope |
| 403 | <a id="low_reputation"></a>`low_reputation` | The human's reputation is below the policy's `min_reputation` | — |
| 404 | <a id="route_not_in_policy"></a>`route_not_in_policy` | Method and path are not in the policy | Check `/.well-known/pentos.json` |
| 429 | <a id="human_quota_exhausted"></a>`human_quota_exhausted` | All of this human's agents together used the window's units | Wait until `resets_at` |
| 429 | <a id="agent_quota_exhausted"></a>`agent_quota_exhausted` | This agent used its own units (`resets_at` is the agent window's) | Wait, or use another agent of the same human |
| 503 | <a id="registry_unavailable"></a>`registry_unavailable` | The gateway fails closed: it cannot read the chain (cached entries are served at most 30 s old, the registry step has 8 s), its boot has not succeeded yet, or the policy hash on-chain no longer matches its policy | Retry later |

## Other gateway responses

These come from the adapters and the public routes, before or outside the pipeline. They are plain `{ "error": ... }` JSON without `X-Pentos-Error` or a `docs` link.

| HTTP | error | Where | Meaning |
|---|---|---|---|
| 400 | <a id="body_not_allowed"></a>`body_not_allowed` | all adapters | A GET or HEAD request carries a body |
| 413 | <a id="payload_too_large"></a>`payload_too_large` | all adapters | The body is larger than `maxBodyBytes` (default 1 MiB); `max_bytes` says the limit. Refused before authentication |
| 400 | <a id="invalid_json"></a>`invalid_json` | Express | `Content-Type` says JSON but the (verified) body does not parse |
| 415 | <a id="unsupported_body"></a>`unsupported_body` | Fastify | Another parser consumed the body without keeping the raw bytes, so it cannot be verified |
| 404 | <a id="no_proof"></a>`no_proof` | `GET /pentos/v1/proof/{epoch}/{did_hash}` | No stored leaves for that epoch (not posted yet, empty, or the on-chain root differs), or the human is not in it |
| 503 | <a id="store_unavailable"></a>`store_unavailable` | `GET /pentos/v1/human/{did_hash}`, `GET /pentos/v1/proof/{epoch}/{did_hash}` | The quota store could not be read |
| 404 | <a id="not_found"></a>`not_found` | Fastify public routes, web app | Nothing at that public path |

## Web app (apps/demo)

The TicketDrop routes in `apps/demo` add these:

| HTTP | error | Meaning |
|---|---|---|
| 503 | <a id="not_configured"></a>`not_configured` | No chain configured (`PENTOS_RPC` and `PENTOS_CONTRACT` unset), so the Pentos routes (`/pentos/v1/*`, Mode B `/tickets`, `/attendees`) are off. `/.well-known/pentos.json` still answers 200 with the policy (and an empty `gateway_pubkey`). The hosted site answers this on `/pentos/v1/*` today |
| 503 | <a id="gateway_unavailable"></a>`gateway_unavailable` | A chain is configured but the guard could not boot (chain unreachable, service not registered, or policy hash mismatch); the reason is in the server log |
| 503 | <a id="demo_not_configured"></a>`demo_not_configured` | No shared store (Upstash or `REDIS_URL`) on Netlify or with `NODE_ENV=production`, so the demo routes are off; `DEMO_ALLOW_MEMORY_STORE=1` allows the in-memory store on one local server |
| 401 | `missing_api_key` / 400 `bad_api_key` | Mode A `POST /tickets` without `X-Api-Key`, or a key over 128 characters |
| 409 | `sold_out` | All 20 tickets are gone |
| 429 | `key_limit` | Mode A: this API key already bought 2 |
| 403 | `pentos_only` | `GET /attendees` in Mode A |
| 401 | `unauthorized` | `/admin/*` without the `DEMO_ADMIN_TOKEN` bearer token |
| 400 / 409 / 502 | `bad_epoch` / `epoch_not_ended` / `receipt_failed` | `POST /admin/receipt`: bad epoch number, epoch still running, or `SubmitReceipt` failed |
| 400 | `bad_json` / `bad_event` | `POST /admin/event` with an unreadable body or an unknown event kind |

## Relayer errors

`POST /v1/pay` answers `{ "reason": ... }`. `PentosAgent.pay()` turns it into `PentosError { status, code }`.

| HTTP | reason | Meaning |
|---|---|---|
| 400 | a contract error name | Simulation or the tx itself failed in the contract (`HumanCapExceeded`, `AgentCapExceeded`, `BadNonce`, `InsufficientVault`, `AgentInvalid`, ...), with `tx_hash` when it reverted on-chain. `ExecutionFailed` if no name could be parsed |
| 400 | `invalid_intent` | Shape check failed; `field` names it |
| 400 | `IntentExpired` / `InvalidSignature` | Checked locally before simulating |
| 400 | `amount_below_minimum` | Below `RELAYER_MIN_AMOUNT` (default 1000 base units); `min_amount` says the limit |
| 400 | `self_payment_refused` | `to` is the paying human's own address (allowed only with `RELAYER_ALLOW_SELF_PAY=1`) |
| 429 | `rate_limited` | Over `RELAYER_RATE_IP` requests per minute from one IP |
| 429 | `agent_busy` | More than `RELAYER_MAX_QUEUED_PER_AGENT` (5) intents waiting behind this agent |
| 429 | `principal_budget_exceeded` / `agent_budget_exceeded` | The human's or the agent's gas budget for the window is used up; `limit` is `txs` or `gas`, `retry-after` says when |
| 502 | `chain_unavailable` / `broadcast_failed` / `tx_result_unknown` | The node could not be reached, refused the broadcast, or the tx landed but its result could not be read (`tx_hash` given) |
| 504 | `chain_timeout` / `broadcast_timeout` / `tx_timeout` | Simulation, broadcast or the wait for the block timed out (`tx_hash` given for `tx_timeout`) |

## Contract errors

Every `ContractError` variant in `contracts/pentos/src/error.rs`. The names are stable: `CONTRACT_ERRORS` (`packages/shared/src/types.ts`) lists them (all but `Std` and `Overflow`), and `parseContractError` pulls them out of tx logs. The console (`apps/demo/lib/chain.ts`, `FRIENDLY`) shows a plain-English sentence for every one of them; the map is typed against `CONTRACT_ERRORS`, so a new error cannot ship without one.

| error | Meaning |
|---|---|
| <a id="Std"></a>`Std` | A CosmWasm standard error, e.g. an invalid address in `addr_validate`. Not a stable name |
| <a id="Overflow"></a>`Overflow` | Arithmetic overflow in a balance or counter |
| <a id="Unauthorized"></a>`Unauthorized` | The sender is not the admin (`VerifyService`, `UpdateConfig`, `ProposeAdmin`, `Unbind`, `VoidReport`, `AllowRebind`), not the pending admin (`AcceptAdmin`), not the service operator (`UpdatePolicy`, `SubmitReceipt`, `Report`), or not the agent's owner (`UpdateAgent`, `RevokeAgent`) |
| <a id="InvalidSignature"></a>`InvalidSignature` | A signature is not 128 hex characters, does not verify, or is high-S (s > n/2). Covers the attestor's signature in `BindPrincipal` / `RefreshBinding`, the agent's in `PaySigned`, and each `RegisterAgents` entry's `sig`, which must be the agent key's signature over `pentos/reg/v1\|chain_id\|contract\|owner\|agent_pubkey` (see `signedNewAgent` in `@pentos/shared`) |
| <a id="AttestationExpired"></a>`AttestationExpired` | The attestation's expiry is not in `(now, now + bind_ttl_max_secs]` |
| <a id="DidAlreadyBound"></a>`DidAlreadyBound` | The DID belongs to another address whose binding is live or lapsed less than 1 day ago. After that grace day, a fresh attestation lets a new address take the DID; the old address is detached (its agents report `epoch`, its vault and bond stay withdrawable by it). The admin can also free a DID at once with `Unbind` |
| <a id="DidUnbound"></a>`DidUnbound` | The admin unbound this address from this DID (`Unbind`); it cannot bind that DID again, even with an unexpired attestation (0.3.0) |
| <a id="AddressAlreadyBound"></a>`AddressAlreadyBound` | The sender is already bound to a different DID |
| <a id="NotBound"></a>`NotBound` | The sender has no principal, or it was detached from its DID (`RefreshBinding`, `SetHumanCap`, `RegisterAgents`, `Deposit`, `PostBond`); `RegisterAgents` also needs the binding to be live. `Unbind` of a DID nobody holds |
| <a id="AgentExists"></a>`AgentExists` | The pubkey is already registered (by anyone; a revoked key cannot be registered again) |
| <a id="AgentNotFound"></a>`AgentNotFound` | `UpdateAgent`, `RevokeAgent`, `PaySigned` or `Report` for a pubkey that was never registered |
| <a id="AgentInvalid"></a>`AgentInvalid` | `PaySigned` from an agent that is not usable: `reason` is `revoked`, `epoch`, `expired`, `unbound`, or `scope` (no `pay` scope). `RevokeAgent` on an agent already revoked gives `revoked` |
| <a id="TooManyAgents"></a>`TooManyAgents` | The batch would take the human's active agents over `max_agents_per_principal` |
| <a id="BatchTooLarge"></a>`BatchTooLarge` | `RegisterAgents` with more than 50 agents |
| <a id="InvalidScope"></a>`InvalidScope` | More than 16 scopes, or a scope that is empty, longer than 32 characters, or outside `[a-z0-9:_-]` |
| <a id="InvalidPubkey"></a>`InvalidPubkey` | An agent or gateway pubkey that is not 66 hex characters of a 33-byte compressed secp256k1 key (`02` / `03`), or an attestor pubkey that is not such a key |
| <a id="InvalidField"></a>`InvalidField` | Shape or range check; the field is named, e.g. `expiry` (agent expiry must be within 365 days, a pay intent within 1 day), `humans` (receipt needs `1 <= humans <= total_units`), `url` (https, or http only for `localhost` / `127.0.0.1`, at most 256 characters), `bind_ttl_max_secs` (1..=604800), `max_agents_per_principal` (1..=1000), `epoch_secs` (not 0), `denom`, `label` (at most 32 characters), `service_id` (3 to 48 of `[a-z0-9-]`), `amount` (not 0), `to` (a `PaySigned` to the Pentos contract itself, whose coins no vault could ever release; 0.3.0), and the 64-hex fields `did_hash`, `policy_hash`, `merkle_root`, `evidence_hash` |
| <a id="BadNonce"></a>`BadNonce` | `PaySigned` nonce is not the agent's last nonce + 1; `expected` gives the right one |
| <a id="IntentExpired"></a>`IntentExpired` | The pay intent's expiry has passed |
| <a id="AgentCapExceeded"></a>`AgentCapExceeded` | The payment would take this agent over its own daily cap |
| <a id="HumanCapExceeded"></a>`HumanCapExceeded` | The payment would take all of this human's agents together over the shared daily cap. Also what every payment gets until the human calls `SetHumanCap`: the cap starts at 0 on purpose |
| <a id="InsufficientVault"></a>`InsufficientVault` | `Withdraw` more than the vault holds, or a payment larger than the owner's vault |
| <a id="InsufficientBond"></a>`InsufficientBond` | `WithdrawBond` more than the posted bond |
| <a id="WrongDenom"></a>`WrongDenom` | `Deposit` or `PostBond` without exactly one coin of the configured denom |
| <a id="ServiceExists"></a>`ServiceExists` | `RegisterService` with a service id already taken |
| <a id="ServiceNotFound"></a>`ServiceNotFound` | `UpdatePolicy`, `SubmitReceipt`, `Report` or `VerifyService` for an unknown service id |
| <a id="ReceiptExists"></a>`ReceiptExists` | A receipt for that (service, epoch) is already posted |
| <a id="FutureEpoch"></a>`FutureEpoch` | `SubmitReceipt` for the epoch still in progress or a later one; only ended epochs (`epoch < now / epoch_secs`) are accepted |
| <a id="PipeInField"></a>`PipeInField` | A field contains `\|`, the payload separator (pubkeys, labels, scopes, service ids, URLs, hashes, `to`, signatures) |
| <a id="NonPayable"></a>`NonPayable` | Funds were attached to a message other than `Deposit` or `PostBond`. Send it without funds |
| <a id="EmptyBatch"></a>`EmptyBatch` | `RegisterAgents` with no agents (`BatchTooLarge` is only for more than 50) |
| <a id="ReportNotFound"></a>`ReportNotFound` | `VoidReport` for an id that was never filed (0.4.0) |
| <a id="ReportVoided"></a>`ReportVoided` | `VoidReport` for a report that is already voided (0.4.0) |
| <a id="NotUnbound"></a>`NotUnbound` | `AllowRebind` for a (DID, address) the admin never unbound, or whose ban was already lifted (0.4.0) |
| <a id="ServiceChanged"></a>`ServiceChanged` | `VerifyService` with an `expect_*` pin that does not match the stored service; `field` is `gateway_pubkey`, `url` or `policy_hash`. The operator changed the service after the admin checked it: check it again (0.4.0) |
| <a id="InvalidMigration"></a>`InvalidMigration` | `migrate` refused: the stored cw2 name is not `crates.io:pentos`, its version cannot be parsed, or it is newer than the code |
