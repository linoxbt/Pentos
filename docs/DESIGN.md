# Pentos design notes

Decisions the build spec ([`Pentos_Build_Spec.pdf`](Pentos_Build_Spec.pdf)) leaves open, and every place the implementation deliberately differs from it. The [README](../README.md) gives the overview; error codes are in [ERRORS.md](ERRORS.md).

## Contents

- [Gateway](#gateway)
- [Relayer](#relayer)
- [Contract: differences from the spec](#contract-differences-from-the-spec)

## Gateway

The guard also runs the rest of spec 11:

- **Kill switch (11.5).** With `chain.ws` set, the guard subscribes to `tm.event='Tx' AND execute._contract_address='<pentos>'` and evicts cached agents on `wasm-revoke_all`, `wasm-agent_revoke`, `wasm-agent_update`, `wasm-agent_register`, `wasm-principal_bind`, `wasm-principal_refresh`, `wasm-principal_detach`, `wasm-principal_unbind` and `wasm-report`; `wasm-policy_update` makes it re-check its policy hash. Measured on the devnet: see **Run records** (all 50 agents refused 0.77 to 1.42 s after the RevokeAll broadcast, block time included). While the websocket is down, agents active in the last 60 s are re-read every 2 s; with neither working for 30 s the guard answers `503 registry_unavailable`.
- **Receipts (11.6).** With `operator` set, each epoch's usage is posted 30 s (`receipts.graceSecs`) after the epoch ends: the usage is snapshotted once per epoch (so a retry posts exactly the same leaves), built into a sorted-leaf, sortPairs sha256 Merkle tree and sent as `SubmitReceipt`; a lease lock in the store lets only one instance post. Once the chain holds the same root, the guard keeps the leaves for 30 days and serves `GET /pentos/v1/proof/{epoch}/{did_hash}` → `{units, leaf, proof[], root}`. An epoch's tree is built once: every human's proof is then kept in the store for 30 days, so the public endpoint costs one small read per request on any instance (`503 store_unavailable` if the store is down). `verifyProof(leaf, proof, root)` checks it against `Receipt.merkle_root`. Empty epochs are skipped; `receipts.epochSecs` must equal the contract's `epoch_secs` (checked at boot), and the contract refuses the epoch still in progress (`FutureEpoch`).
- **Reports (11.7).** `guard.report({ agent, reason, evidence })` stores RFC 8785 canonical evidence JSON for 90 days (retrievable with `guard.evidence(hash)`), and submits `Report` with its sha256. Three `scope_denied` from one agent within 60 s fire a report automatically, at most once per agent per 10 minutes. Error codes are documented in [docs/ERRORS.md](ERRORS.md).

Gateway choices the spec leaves open:

- **Signature and registry before replay.** The pipeline verifies the signature and looks the agent up before `SET NX` on the nonce (spec 11.1 lists replay first), so forged requests and unregistered keys (`unknown_agent`) cannot burn an agent's nonces or fill Redis. Nothing is charged or served before the nonce claim.
- **Quota probe.** `HEAD /pentos/v1/quota` (any HEAD on a route the policy does not cover) is a signed probe that returns `204` with the quota headers and consumes nothing; `PentosAgent.quota()` uses it. Errors on HEAD carry the code in `X-Pentos-Error`.
- **Lua script** is the spec 11.4 script, extended to return the agent counter too, to add the request to the epoch's usage hash (for receipts) in the same atomic step, and to skip the writes when the cost is 0 (cost-0 reads keep working after the quota runs out). When the handler answers 5xx, `guard.settle(ctx, status)` refunds the quota and, until the epoch is snapshotted, the usage; `withPentos` and the Express and Fastify adapters call it.
- **Fail closed.** Cached agents live 20 s. While the chain is unreachable an entry is served for up to 10 s more (30 s old at most), then `503 registry_unavailable`. An evicted entry (revoke event) is never served stale, and a chain read that started before an eviction is discarded and repeated (generation counters), so an in-flight read cannot undo a revoke.
- **Bounded memory and time.** The caches are LRUs (10,000 agents, 1,000 unknown keys, 10,000 owners). Every RPC call times out after 5 s, and the registry step of one request after 8 s (then 503). A failed boot (store or chain unreachable) is retried with backoff from 1 s up to 30 s instead of being cached. If the policy hash on-chain changes and no longer matches, the guard answers 503 until it matches again.
- **Bodies.** Adapters read at most 1 MiB (`maxBodyBytes`) before authentication, then answer `413 payload_too_large`; a GET or HEAD with a body gets `400 body_not_allowed`.
- **Logs.** JSON lines (pino-compatible, or pass your own `logger`) with a `req_id` per request; a plain `x-request-id` from the caller is kept, otherwise one is generated, and it is echoed in the response. `PENTOS_LOG_LEVEL` sets the level. Signatures, keys and bodies are never logged.
- **`PENTOS_WS`** may end in `/websocket` or not: CosmJS appends `/websocket` itself, so the guard strips it (otherwise the subscription silently never connects).
- **Extra evictions:** `wasm-agent_register` (a key cached as unknown works at once), `wasm-principal_refresh` and `wasm-report` (reputation may have changed), `wasm-principal_detach` and `wasm-principal_unbind` (the old owner's agents are invalid).
- **Hard refusals.** A moved revocation epoch, a missing DID or a past expiry is refused whatever `require_bound` says; the contract reports agents of a detached owner as `epoch`. Only a lapsed attestation is the soft `principal_unbound`.
- **Paths.** The policy is matched case-insensitively on static segments. A target a router could read differently gets `400 non_canonical_path`: absolute-form, dot segments, a `#` anywhere, any character outside RFC 3986 path characters (`;`, spaces, `|`, `^`, non-ASCII: percent-encode them), and percent-escaped letters, digits, `/` or `\\`. So the framework's routing can only be stricter than the policy.
- **Lookup lanes.** Chain reads have bounded queues; keys never seen on-chain share a small lane (4 at once, 64 waiting), so a flood of random keys cannot delay reloads of known agents. A key named in a `wasm-agent_register` event counts as known at once, so a newly registered agent is not stuck behind the flood either. Keys registered before the gateway started and never seen since still share the small lane until their first successful read: rate-limit unauthenticated traffic per client at the edge.
- **Route keys** support `:param` segments and a trailing `/*`. Scopes and service ids use the contract's character rules so any valid policy can be registered.

## Relayer

Relayer choices the spec leaves open:

- **Gas budgets.** The relayer pays every fee, so it limits each principal (did_hash) and each agent key per rolling window (default 1 hour: 200 txs and 60M gas per principal, 60 txs and 18M gas per agent); over the limit it answers `429 principal_budget_exceeded` / `agent_budget_exceeded`. Payments below `RELAYER_MIN_AMOUNT` (default 1000 base units) are refused, and so are payments to the paying human's own address unless `RELAYER_ALLOW_SELF_PAY=1`.
- **Timeouts and balance.** RPC calls time out after `RELAYER_RPC_TIMEOUT_MS` (10 s) and a tx wait after `RELAYER_TX_TIMEOUT_MS` (30 s). The balance is checked at boot, every `RELAYER_BALANCE_CHECK_MS` (60 s) and after a broadcast fails for funds; below 1 MEC it logs an error, below 5 MEC a warning.
- **Network.** `RELAYER_CORS_ORIGINS` is required when `NODE_ENV=production` (`*` only if set on purpose). `X-Forwarded-For` is ignored unless `RELAYER_TRUST_PROXY` (or `TRUST_PROXY`) gives the number of proxy hops to trust.
- **Simulator account.** The SDK 0.47 ante handler checks the signer's sequence during simulation against check state, which moves with every pending relayer tx, so simulating as the relayer while it broadcasts fails with `account sequence mismatch`. Simulations run as a second key from the same mnemonic (HD index 1), which never sends and is created on-chain with 1 umec at boot. `PaySigned` does not depend on the sender, so gas and contract checks are identical, and simulation stays parallel. Only signing and `broadcast_tx_sync` go through the single p-queue, with a locally tracked sequence: it is reset from the node's "expected" value on `account sequence mismatch`, and resynced from the chain after a broadcast or tx timeout.
- **Simulation sees the last block only** (CheckTx does not run wasm). When 50 pays race, intents that pass simulation in the same block still revert on-chain with `HumanCapExceeded`; the relayer waits for the block and returns that error with the `tx_hash`. The relayer pays gas for those, which the spec's demo note expects.
- **Local signature check** before simulating, so forged or malformed intents never reach the chain.
- **Per-agent mutex** holds until the tx is in a block, so an agent's next intent simulates against its updated nonce. More than 5 intents waiting behind one agent get `429 agent_busy`.

## Contract: differences from the spec


- **`agent_count` counts agents valid at the current epoch.** `RevokeAgent` decrements it and `RevokeAll` resets it to 0. Otherwise a human who re-runs the demo hits `max_agents_per_principal` after two rounds of 50.
- **`AddressAlreadyBound` error (new).** An address already bound to one DID can't bind a second one.
- **DID re-binding.** A DID stays with its address while the binding is live and for 1 day after `attested_until`. After that, a fresh attestation lets another address take it: the old principal is detached (`wasm-principal_detach`: its epoch is bumped so every agent reads `epoch`; its vault and bond stay withdrawable by the old address). The admin can free a DID at once with `Unbind { did_hash }` (`wasm-principal_detach` + `wasm-principal_unbind`), for recovery after an attestor-key compromise.
- **Two-step admin transfer:** `ProposeAdmin { new_admin }`, then `AcceptAdmin {}` from the new address; `PendingAdmin {}` shows the proposal.
- **Key possession.** Each `NewAgent` carries `sig`, the agent key's signature over `pentos/reg/v1|chain_id|contract|owner|agent_pubkey_hex`.
- **Funds only where they belong.** Every message except `Deposit` and `PostBond` refuses attached funds (`NonPayable`).
- **Bounds.** `RegisterAgents` needs 1 to 50 agents (`EmptyBatch`, `BatchTooLarge`); agent expiry is at most 365 days ahead and a pay intent's expiry at most 1 day ahead; service URLs must be `https://` (`http://` only for `localhost` / `127.0.0.1`); `bind_ttl_max_secs` is 1..=604800 and `max_agents_per_principal` 1..=1000. `epoch_secs` is set at instantiate and cannot be changed (`UpdateConfig` no longer takes it).
- **Receipts** are accepted only for ended epochs (`FutureEpoch`) and only with `1 <= humans <= total_units`.
- **`InvalidField { field }`, `InsufficientBond`, `NonPayable`, `EmptyBatch`, `FutureEpoch` and `InvalidMigration` errors (new).**
- **`migrate`** checks the cw2 record: it refuses another contract's state and downgrades (`InvalidMigration`).
- **`Service.gateway_pubkey` is stored as hex,** not `Binary`, to match `/.well-known/pentos.json`.
- **Validity reasons also include `scope`** (`AgentInvalid { reason: "scope" }`) when an agent without `pay` tries to pay.
- **`AgentSpend { agent_pubkey, day? }`** returns one agent's spend for a UTC day against its own cap.
- **Lazy pruning:** each payment removes that agent's and that human's previous-day spend entries.

- **Reputation follows the DID** (spec 3.2 rule 1). Reports, counted revocations and tenure are kept per DID (`DID_REP`), not per address, so letting a binding lapse and re-binding the same ME ID from another address (for example a sub-account) keeps the record. Each agent stores its owner's DID at registration, so reports still reach the DID after the owner is detached, except for agents of an address the admin unbound from that DID (a squatter's agents never strike the real owner). `migrate` from 0.2.x does not walk every principal (that would not fit in one block on a large chain): a missing per-DID record is built from the bound address's facts the first time it is needed, so reputation bookkeeping can never block `RevokeAll`.
- **Unbind sticks.** An address the admin unbound cannot bind that DID again (`DidUnbound`), even with an attestation that has not expired. After an attestor-key compromise, also rotate `attestor_pubkey` with `UpdateConfig`.
- **Report griefing fix.** `RegisterService` is permissionless, so only services the admin marks verified (`VerifyService`, new) affect reputation, and at most one strike per (service, DID, UTC day). `UpdatePolicy` with a new gateway key or URL clears the verification until the admin checks the service again. Every report is still stored and emitted, with `counted=true|false`.
- **Revocations that count.** `RevokeAgent` costs reputation only when the agent could still act (`wasm-agent_revoke` has `counted`); revoking an expired or already-killed agent is cleanup. A lapsed attestation does not make it free: gateways with `require_bound` off still serve such agents. `RevokeAll` always counts.
- **Admin remediation tools (0.4.0).** `pnpm admin` runs them (see [docs/RUNBOOK.md](RUNBOOK.md#10-admin-tools)).
  - `VoidReport { id }` undoes a report. A counted one gives its strike back to the DID and frees that (service, DID, day) slot, so a genuine report that day can count. Each report can be voided once (`ReportVoided`; unknown ids give `ReportNotFound`). Reports now store the DID they charged and whether they counted; for reports filed by 0.3.x, `VoidReport` works that out from the strike record and never gives the same strike back twice. Event `wasm-report_void` (`id`, `service_id`, `did_hash`, `uncounted`, `admin`).
  - `AllowRebind { did_hash, addr }` lifts the ban `Unbind` put on that (DID, address), so the address can bind the DID again with a fresh attestation (`NotUnbound` if there is no ban). Event `wasm-rebind_allowed`.
  - `VerifyService` takes optional `expect_gateway_pubkey`, `expect_url` and `expect_policy_hash`. If one is given and the stored service differs, it fails with `ServiceChanged { field }`, so an operator cannot swap the service between the admin's check and the verify. Old messages without the pins still work; `wasm-service_verify` has `pinned=true|false`. `pnpm service:register --verify` and `pnpm admin verify-service` always send the pins.
  - `migrate` from 0.3.x needs no data rewrite: the new report fields default for old reports.
- **Repeatable demo.** With one strike per day, three same-day demo runs leave the demo human at 340, above `min_reputation: 300` (tested). The pay scene sets the cap to "spent today + 0.1 MEC", so "exactly 10 succeed" repeats.
