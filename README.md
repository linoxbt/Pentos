# Pentos

**50 agents. 1 human. 1 shared quota.**

Pentos binds AI agents to the verified human who answers for them. Each agent key is registered on ME Hub under one ME ID, and every service that runs the Pentos gateway counts usage, spending and accountability per human, not per agent. One person with 50 agents gets one shared quota, one shared spending cap and one kill switch.

Built for MetaEarth Hackathon 2026: HARBOR (AI and Trust Infrastructure), for ME Hub testnet `mechain_400-1`. **Live on ME Hub testnet:** contract `me1z6lp7ddyvdcufvm4rw2xe2ppsgctvymjrk0n6anprxchu0ult2kstwnk5j`, with the attestor, relayer and Redis hosted on Railway and the app at https://pentos-devstation.vercel.app, where TicketDrop is registered on-chain (a copy also runs at https://pentos-app.netlify.app; [deployment details](docs/RUNBOOK.md#live-deployment-me-hub-testnet-2026-12-10)). The recorded runs below are on a local CosmWasm devnet (wasmd with ME Hub settings); a testnet run needs two humans with real ME IDs. Full spec: [`docs/Pentos_Build_Spec.pdf`](docs/Pentos_Build_Spec.pdf).

## Status

| Milestone | State |
|---|---|
| M0 Setup: monorepo, toolchain, hello contract | Done on the local devnet (wasmvm 1.4). Not run on the ME testnet: no RPC endpoint from ME yet, no funded deployer |
| M1 Contract core | Done: contract 0.4.0 (T1 to T12, extras, the audit fixes, the independent review's fixes and the admin remediation tools) passes its tests; deployed and smoke-tested on the local devnet |
| M2 Attestor + console Bind/Agents | Attestor done (unit tests + devnet e2e bind with the DID stub; the ME Hub DID lookup has not been tried against a real chain). Console Bind/Agents done (devnet smoke in Chromium) |
| M3 Gateway, SDK, TicketDrop A/B, swarm | Done: gateway + agent SDK (unit, real-Redis atomicity, adapters), TicketDrop Mode A sweeps 20, Mode B sells exactly 2 and refuses 48 with `human_quota_exhausted` (devnet e2e x3) |
| M4 Vault/PaySigned in relayer + Allowance | Relayer + SDK `pay()` done (unit + devnet: 50 concurrent pays, exactly 10 land). Allowance screen done |
| M5 Receipts, reports, kill switch, MCP | Kill switch (websocket; on the devnet the first agent is refused 0.51 to 1.07 s after the broadcast, see Run records), receipts + proofs, reports, MCP server (stdio + Streamable HTTP), console Usage (in-browser proof check) and Kill screens done |
| M6 /live + README run records | `/live` done (with a replay of a recorded run); devnet run records below; deployed as one Netlify site with no chain, attestor, relayer or Redis connected. Testnet records and the video wait on ME Hub endpoints ([docs/RUNBOOK.md](docs/RUNBOOK.md)) |

## Repository layout

| Path | What it is |
|---|---|
| `contracts/pentos/` | The CosmWasm contract (Rust, crate 0.4.0): principals, agents, vault, services, receipts, reports |
| `contracts/hello/` | M0 smoke-test counter contract |
| `packages/shared/` | `@pentos/shared`: canonical signing payloads (bind, pay, request, agent registration), chain config, contract types, golden vectors shared with Rust |
| `packages/agent/` | `@pentos/agent` SDK: keys, signed fetch, discover, status, quota, `pay()` through the relayer |
| `packages/gateway/` | `@pentos/gateway`: request pipeline, policy hash, atomic Lua quota, registry cache and websocket watcher, receipts, reports, Express/Fastify/Next adapters |
| `packages/mcp/` | `@pentos/mcp`: MCP server (stdio + Streamable HTTP), bundled to `dist/stdio.js` and `dist/serve-http.js` |
| `services/attestor/` | ME ID attestor (Fastify), plus `scripts/probe-meid.ts` to inspect the DID module |
| `services/relayer/` | PaySigned relayer (Fastify): simulate, ordered broadcast, gas budgets, parsed contract errors |
| `apps/demo/` | The web app (one Next.js app, one URL): landing page `/`, console `/console`, TicketDrop `/ticketdrop` + `/live` and its gateway routes; swarm runner and demo e2e in `scripts/` |
| `scripts/` | `keygen.ts`, `deploy.ts`, `register-service.ts`, `chain-smoke.ts`, `devnet.sh` |
| `deployments/` | `devnet-runs.json` (demo e2e, tracked); `devnet.json` / `testnet.json` written by `deploy.ts` |
| `docs/` | Build spec, PHASES, DEVNET, RUNBOOK, SUBMISSION, ERRORS |
| `schema/` | JSON schemas from `pnpm schema` (generated, gitignored) |
| `.github/workflows/ci.yml` | CI: lint, typecheck, TS tests, web build; clippy, cargo test, wasm build and `cosmwasm-check` |

## Prerequisites

- Rust via rustup. `rust-toolchain.toml` pins **1.78.0** with the `wasm32-unknown-unknown` target
- Docker (for `cosmwasm/optimizer:0.17.0`)
- `cosmwasm-check` 1.5: `cargo +1.78.0 install cosmwasm-check --version "~1.5" --locked`
- Node 20+ and pnpm (`corepack enable pnpm`)

## Quickstart

```bash
pnpm install             # also bundles the MCP server into packages/mcp/dist
pnpm test                # pnpm test:ts (vitest in every package) + cargo test (contracts)
pnpm lint                # ESLint (flat config, eslint.config.js)
pnpm typecheck           # tsc for scripts/ and every package
pnpm build:contract      # optimizer -> artifacts/pentos.wasm, artifacts/hello.wasm
pnpm check:contract      # wasmvm 1.4 capability check
```

CI (`.github/workflows/ci.yml`) runs lint, typecheck, `pnpm test:ts` and the web build, and in a second job clippy, `cargo test`, the raw wasm build and `cosmwasm-check`. Every environment variable the apps, services and scripts read is listed, with its default, in `.env.example`.

### M0 smoke test on ME Hub (do this before deploying pentos)

Not done yet: it needs ME's testnet RPC endpoint.

1. `cp .env.example .env`, then set `PENTOS_RPC` and `DEPLOYER_MNEMONIC` (fund the deployer from the faucet).
2. `pnpm build:contract`
3. `pnpm chain:hello`: uploads, instantiates, executes `increment` once and checks the count.

If the Hub rejects the optimizer build (bulk-memory / reference-types opcodes, capability mismatch), the raw build from Rust 1.78 also passes `cosmwasm-check`:

```bash
RUSTFLAGS='-C link-arg=-s' cargo build --release --lib --target wasm32-unknown-unknown
pnpm chain:hello --wasm target/wasm32-unknown-unknown/release/hello.wasm
```

### Deploy pentos (M1)

1. `pnpm keygen` prints a new attestor key. Put its `private_key_hex` in `.env` as `ATTESTOR_PRIVATE_KEY` (and later only in Railway), or only its `pubkey_hex` as `ATTESTOR_PUBKEY_HEX`.
2. `pnpm chain:deploy`: uploads `artifacts/pentos.wasm` (or the raw build), instantiates with `epoch_secs` from `PENTOS_EPOCH_SECS` (default 600; fixed for the contract's life), `bind_ttl_max_secs 604800`, `max_agents_per_principal 100`, then writes `deployments/testnet.json` and `PENTOS_CONTRACT` / `PENTOS_CODE_ID` / `PENTOS_EPOCH_SECS` into `.env`.

Generate JSON schemas with `pnpm schema` (written to `schema/`, gitignored).

## Contract

All of spec section 8 plus the audit and review fixes and the admin tools (crate 0.4.0): 23 execute messages, 13 queries, `wasm-*` events per 8.7, error names per 8.8, reputation per 8.9. The messages added to the spec are `Unbind` (admin), `ProposeAdmin` / `AcceptAdmin` (two-step admin transfer), `VerifyService` (admin), and in 0.4.0 `VoidReport` and `AllowRebind` (admin); the queries added are `AgentSpend`, `PendingAdmin` and `Report { id }`. Every error is listed in [docs/ERRORS.md](docs/ERRORS.md).

**Signing.** Every signature is secp256k1 over `sha256(utf8(payload))`, 64-byte compact, hex. The contract rejects high-S signatures (s > n/2). The payloads are domain-separated and carry the chain ID and contract address where they are verified on-chain:

```
bind:     pentos/bind/v1|{chain_id}|{contract}|{owner}|{did_hash}|{expiry}
pay:      pentos/pay/v1|{chain_id}|{contract}|{agent_pubkey}|{to}|{amount}|{nonce}|{expiry}
register: pentos/reg/v1|{chain_id}|{contract}|{owner}|{agent_pubkey}
request:  pentos/req/v1|{service_id}|{METHOD}|{path_and_query}|{sha256(body)}|{ts}|{nonce}
did:      did_hash = sha256("pentos/did/v1|" + did)
leaf:     sha256("pentos/leaf/v1|" + did_hash + "|" + units)
```

`register` is signed by each agent key itself and sent as `NewAgent.sig` in `RegisterAgents`, so nobody can register (and squat) a public key they do not hold; `signedNewAgent` in `packages/shared/src/register.ts` builds it. Builders live in `packages/shared/src/payloads.ts` and `register.ts` (TS) and `contracts/pentos/src/sig.rs` (Rust). `packages/shared/test/golden.json` is checked by both test suites, including byte-identical RFC 6979 signatures. Regenerate it only for an intentional format change: `pnpm golden`.

### Local devnet

See [docs/DEVNET.md](docs/DEVNET.md): a local CosmWasm devnet (wasmd with ME Hub settings: `wasmd` v0.43, wasmvm 1.4, prefix `me`, denom `umec`), used for every end-to-end test until ME publishes the testnet endpoints. It deploys with 30 s receipt epochs. The build plan is in [docs/PHASES.md](docs/PHASES.md).

## Gateway and agent SDK

```ts
import { createPentosGuard } from '@pentos/gateway';
import { pentosExpress } from '@pentos/gateway/express';   // or /fastify, /next (withPentos)

const guard = await createPentosGuard({            // throws if the policy hash differs from the chain
  policy, chain: { chainId, rpc }, contract,
  redis: { url: UPSTASH_REDIS_REST_URL, token: UPSTASH_REDIS_REST_TOKEN }, // or { url: 'redis://...' }
});
app.use(pentosExpress(guard));                     // before body parsers; serves /.well-known/pentos.json
// handlers read req.pentos = { didHash, agent, scopes, remaining, resetsAt, reputation, ... }
```

```ts
import { PentosAgent } from '@pentos/agent';
const agent = PentosAgent.fromKey(process.env.PENTOS_AGENT_KEY!, { rpc, contract });
await agent.fetch('https://svc/tickets', { method: 'POST', body: JSON.stringify({ qty: 1 }) }); // throws PentosError on 4xx/503 codes
await agent.quota('https://svc');                  // { remaining, resetsAt }, consumes nothing
```

Before it signs anything for a service, the SDK reads the service id from the chain and checks that the registered URL has the origin it is calling; otherwise it throws `ServiceVerificationError` and sends nothing, so a host cannot claim another service's id and replay the signed request there. The check runs whenever `rpc` and `contract` are set (`verifyService: false` turns it off for local tests; the MCP server reads `PENTOS_VERIFY_SERVICE`). Signed requests and discovery do not follow redirects unless `init.redirect` asks for it: following one would send the signed headers to the origin the redirect names.

Tests: `pnpm --filter @pentos/gateway test` (every error code, boot check, Express/Fastify over HTTP, 200 concurrent requests from 50 agents against a real `redis-server`, event eviction, polling fallback, fail closed, revocation races, body limits, Merkle proofs, reports), and `pnpm e2e` for every devnet suite in turn (bind, gateway, kill switch, receipts, reports, 50-agent pay, then the demo e2e).

The guard also runs the rest of spec 11:

- **Kill switch (11.5).** With `chain.ws` set, the guard subscribes to `tm.event='Tx' AND execute._contract_address='<pentos>'` and evicts cached agents on `wasm-revoke_all`, `wasm-agent_revoke`, `wasm-agent_update`, `wasm-agent_register`, `wasm-principal_bind`, `wasm-principal_refresh`, `wasm-principal_detach`, `wasm-principal_unbind` and `wasm-report`; `wasm-policy_update` makes it re-check its policy hash. Measured on the devnet: see **Run records** (all 50 agents refused 0.77 to 1.42 s after the RevokeAll broadcast, block time included). While the websocket is down, agents active in the last 60 s are re-read every 2 s; with neither working for 30 s the guard answers `503 registry_unavailable`.
- **Receipts (11.6).** With `operator` set, each epoch's usage is posted 30 s (`receipts.graceSecs`) after the epoch ends: the usage is snapshotted once per epoch (so a retry posts exactly the same leaves), built into a sorted-leaf, sortPairs sha256 Merkle tree and sent as `SubmitReceipt`; a lease lock in the store lets only one instance post. Once the chain holds the same root, the guard keeps the leaves for 30 days and serves `GET /pentos/v1/proof/{epoch}/{did_hash}` → `{units, leaf, proof[], root}`. An epoch's tree is built once: every human's proof is then kept in the store for 30 days, so the public endpoint costs one small read per request on any instance (`503 store_unavailable` if the store is down). `verifyProof(leaf, proof, root)` checks it against `Receipt.merkle_root`. Empty epochs are skipped; `receipts.epochSecs` must equal the contract's `epoch_secs` (checked at boot), and the contract refuses the epoch still in progress (`FutureEpoch`).
- **Reports (11.7).** `guard.report({ agent, reason, evidence })` stores RFC 8785 canonical evidence JSON for 90 days (retrievable with `guard.evidence(hash)`), and submits `Report` with its sha256. Three `scope_denied` from one agent within 60 s fire a report automatically, at most once per agent per 10 minutes. Error codes are documented in [docs/ERRORS.md](docs/ERRORS.md).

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

`POST /v1/pay {agent_pubkey, to, amount, nonce, expiry, sig}` returns `200 {tx_hash, height, gas_used}`, `400 {reason}` with the contract error (`HumanCapExceeded`, `BadNonce`, `AgentCapExceeded`, ...), `invalid_intent {field}`, `amount_below_minimum` or `self_payment_refused`, `429` (`rate_limited`, `agent_busy`, `principal_budget_exceeded`, `agent_budget_exceeded`, with `retry-after`), `502` (`chain_unavailable`, `broadcast_failed`, `tx_result_unknown`) or `504` (`chain_timeout`, `broadcast_timeout`, `tx_timeout`). `GET /v1/status` returns `{relayer_address, balance_umec, chain_id, contract, queue, limits, stats}`, and `GET /healthz` `{ok: true}`. Agents call it through `PentosAgent.pay({ to, amount })`, which reads the nonce from the chain, serialises its own pays, and retries once on `BadNonce`. All codes are in [docs/ERRORS.md](docs/ERRORS.md).

```bash
PENTOS_ENV_FILE=../../.env.devnet pnpm --filter @pentos/relayer start   # local devnet
pnpm --filter @pentos/relayer e2e                                       # 50 agents vs a 0.1 MEC cap
```

Measured on the devnet: 50 concurrent pays from 50 agents of one human settle in 1.4 to 2.0 s (see **Run records**), within one or two blocks: 10 land and 40 return `HumanCapExceeded`.

Relayer choices the spec leaves open:

- **Gas budgets.** The relayer pays every fee, so it limits each principal (did_hash) and each agent key per rolling window (default 1 hour: 200 txs and 60M gas per principal, 60 txs and 18M gas per agent); over the limit it answers `429 principal_budget_exceeded` / `agent_budget_exceeded`. Payments below `RELAYER_MIN_AMOUNT` (default 1000 base units) are refused, and so are payments to the paying human's own address unless `RELAYER_ALLOW_SELF_PAY=1`.
- **Timeouts and balance.** RPC calls time out after `RELAYER_RPC_TIMEOUT_MS` (10 s) and a tx wait after `RELAYER_TX_TIMEOUT_MS` (30 s). The balance is checked at boot, every `RELAYER_BALANCE_CHECK_MS` (60 s) and after a broadcast fails for funds; below 1 MEC it logs an error, below 5 MEC a warning.
- **Network.** `RELAYER_CORS_ORIGINS` is required when `NODE_ENV=production` (`*` only if set on purpose). `X-Forwarded-For` is ignored unless `RELAYER_TRUST_PROXY` (or `TRUST_PROXY`) gives the number of proxy hops to trust.
- **Simulator account.** The SDK 0.47 ante handler checks the signer's sequence during simulation against check state, which moves with every pending relayer tx, so simulating as the relayer while it broadcasts fails with `account sequence mismatch`. Simulations run as a second key from the same mnemonic (HD index 1), which never sends and is created on-chain with 1 umec at boot. `PaySigned` does not depend on the sender, so gas and contract checks are identical, and simulation stays parallel. Only signing and `broadcast_tx_sync` go through the single p-queue, with a locally tracked sequence: it is reset from the node's "expected" value on `account sequence mismatch`, and resynced from the chain after a broadcast or tx timeout.
- **Simulation sees the last block only** (CheckTx does not run wasm). When 50 pays race, intents that pass simulation in the same block still revert on-chain with `HumanCapExceeded`; the relayer waits for the block and returns that error with the `tx_hash`. The relayer pays gas for those, which the spec's demo note expects.
- **Local signature check** before simulating, so forged or malformed intents never reach the chain.
- **Per-agent mutex** holds until the tx is in a block, so an agent's next intent simulates against its updated nonce. More than 5 intents waiting behind one agent get `429 agent_busy`.

### Where the contract differs from the spec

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
- **Admin remediation tools (0.4.0).** `pnpm admin` runs them (see [docs/RUNBOOK.md](docs/RUNBOOK.md#10-admin-tools)).
  - `VoidReport { id }` undoes a report. A counted one gives its strike back to the DID and frees that (service, DID, day) slot, so a genuine report that day can count. Each report can be voided once (`ReportVoided`; unknown ids give `ReportNotFound`). Reports now store the DID they charged and whether they counted; for reports filed by 0.3.x, `VoidReport` works that out from the strike record and never gives the same strike back twice. Event `wasm-report_void` (`id`, `service_id`, `did_hash`, `uncounted`, `admin`).
  - `AllowRebind { did_hash, addr }` lifts the ban `Unbind` put on that (DID, address), so the address can bind the DID again with a fresh attestation (`NotUnbound` if there is no ban). Event `wasm-rebind_allowed`.
  - `VerifyService` takes optional `expect_gateway_pubkey`, `expect_url` and `expect_policy_hash`. If one is given and the stored service differs, it fails with `ServiceChanged { field }`, so an operator cannot swap the service between the admin's check and the verify. Old messages without the pins still work; `wasm-service_verify` has `pinned=true|false`. `pnpm service:register --verify` and `pnpm admin verify-service` always send the pins.
  - `migrate` from 0.3.x needs no data rewrite: the new report fields default for old reports.
- **Repeatable demo.** With one strike per day, three same-day demo runs leave the demo human at 340, above `min_reputation: 300` (tested). The pay scene sets the cap to "spent today + 0.1 MEC", so "exactly 10 succeed" repeats.

### Open items

- **ME testnet.** Deployed and hosted (see the top of this file). The recorded runs are still devnet runs: a testnet run needs two humans with real ME IDs to bind and register agents.
- **MEC decimals.** ME Hub uses 8 (1 MEC = 10^8 umec); the devnet uses 6. `PENTOS_MEC_DECIMALS` defaults by chain ID, and the demo scripts derive amounts with `toBaseUnits`.

## Web app

Everything a person opens lives in one Next.js app, `apps/demo`, at one URL:

| Path | |
|---|---|
| `/` | Landing page: what Pentos is, how it works, the recorded devnet runs (numbers read from `deployments/devnet-runs.json`) |
| `/console/...` | The console (below) |
| `/ticketdrop`, `/live` | The TicketDrop demo and its big-screen view (see Demo) |
| `/tickets`, `/events`, `/attendees`, `/.well-known/pentos.json`, `/pentos/v1/*` | TicketDrop's API and Pentos gateway routes, at the origin root where agents expect them |
| `/admin/reset`, `/admin/receipt`, `/admin/event`, `/api/live` | Demo control (Bearer `DEMO_ADMIN_TOKEN`) and the `/live` snapshot |

It is deployed at https://pentos-devstation.vercel.app (Vercel), wired to the ME Hub testnet contract, the Railway attestor and relayer, and Redis; TicketDrop is registered on-chain at that URL, so agents using the SDK sign only for it. A copy with the same settings runs at https://pentos-app.netlify.app. Deployed without a chain, attestor, relayer or Redis, the app still runs: `/.well-known/pentos.json` answers 200 with the policy it would enforce (`gateway_pubkey` stays empty until a guard has booted against a chain), `/pentos/v1/*` answers `503 not_configured`, the TicketDrop routes answer `503 demo_not_configured`, the console shows that no chain is connected, and `/live` can replay a recorded devnet run ("Replay recorded run").

All demo state (mode, tickets, the `/live` grid, feed and kill timer) lives in the gateway's store, Redis or Upstash, so every server instance agrees. Without `UPSTASH_REDIS_REST_URL` + `UPSTASH_REDIS_REST_TOKEN` (or `REDIS_URL`) the store is in memory and per process: fine for `next dev` and the scripts, but on Netlify or with `NODE_ENV=production` the demo routes answer `503 demo_not_configured` unless `DEMO_ALLOW_MEMORY_STORE=1` (one local server only, never serverless). Every page gets a Content-Security-Policy and the usual security headers; its `connect-src` allows the `NEXT_PUBLIC_PENTOS_*` RPC, REST, attestor and service origins, plus `PENTOS_CSP_CONNECT_EXTRA`, all read at build time.

```bash
pnpm --filter @pentos/demo dev        # http://localhost:3000
```

## Console

`/console` is the human's app (spec 14): Next.js App Router, Tailwind and CosmJS, a light UI with a violet accent, mobile-first (360 px) for the ME Pass browser or desktop Keplr.

| Screen | What it does |
|---|---|
| Bind | Shows the address being checked and its ME ID status; Bind or Refresh (attestor, then `BindPrincipal` / `RefreshBinding`) |
| Agents | Keys generated in the browser, 1 to 50 per transaction, each signing its own registration proof. The private keys are shown (with an `agents.json` download) before anything is broadcast; Register is enabled only after "I saved the keys". A "TicketDrop demo preset" fills in the 50 agents the swarm expects. Filter, edit, revoke |
| Allowance | Vault and wallet balance, today's spend against the shared cap, deposit / withdraw / set cap, recent payments |
| Usage | Reputation; per service: units used today vs quota, recent receipts, and "check mine", which verifies the gateway's Merkle proof in the browser against the on-chain root |
| Kill | Active agent count, last kill switch, and "Stop all agents" (`RevokeAll`, with a confirm step) |

Wallets: an injected ME Pass provider if present, Keplr or Leap otherwise, after `experimentalSuggestChain`. A mnemonic signer exists for the local devnet only (`NEXT_PUBLIC_PENTOS_DEV_SIGNER=1`) and is refused on `mechain_*` chain IDs. Configuration is in `apps/demo/.env.console.example`. With `NEXT_PUBLIC_PENTOS_SERVICES` empty, the Usage screen reads this same origin's gateway (TicketDrop).

```bash
pnpm --filter @pentos/demo dev            # http://localhost:3000/console
pnpm --filter @pentos/demo e2e:console    # devnet smoke: bind, 3 agents, cap, deposit, usage, kill switch in Chromium at 360 px
```

Gateways serve `GET /pentos/v1/human/{did_hash}` (units used in the current window) and the discovery and proof routes with `Access-Control-Allow-Origin: *`, so the console can read them from the browser.

## MCP server

`@pentos/mcp` turns any MCP client into a Pentos agent (spec 13). The server holds the agent key; the model only calls tools.

| Tool | Does |
|---|---|
| `pentos_whoami` | pubkey, owner, did_hash prefix, scopes, valid + reason (read-only) |
| `pentos_discover {base_url}` | the service's `/.well-known/pentos.json` |
| `pentos_fetch {url, method, headers?, body?}` | signed request; `{status, headers, body}` (16 KB max), Pentos refusals in `pentos_error` |
| `pentos_quota {base_url}` | `{remaining, resets_at}` without consuming |
| `pentos_pay {to, amount_umec, memo?}` | pays through the relayer, only with the `pay` scope |

There are no register, revoke, update or withdraw tools: those need the human's signature, so a model can never widen its own permissions. Requests go only to hosts in `PENTOS_ALLOWED_HOSTS` (`host`, `host:port`, or `*.domain`), and the model cannot set `X-Pentos-*` headers. With `PENTOS_RPC` and `PENTOS_CONTRACT` set, the SDK checks each service's registered URL before signing (`PENTOS_VERIFY_SERVICE=0` turns that off).

`@pentos/mcp` is not published on npm yet. `pnpm install` bundles it into `packages/mcp/dist/stdio.js` and `dist/serve-http.js` (`pnpm --filter @pentos/mcp build` rebuilds them), which run under plain `node`:

```bash
# stdio (Claude Code, Claude Desktop, ...)
claude mcp add pentos -e PENTOS_AGENT_KEY=<hex> -e PENTOS_RPC=http://127.0.0.1:26657 \
  -e PENTOS_CONTRACT=me1... -e PENTOS_CHAIN_ID=pentos-devnet-1 -e PENTOS_RELAYER_URL=http://127.0.0.1:8788 \
  -e PENTOS_ALLOWED_HOSTS=localhost:3000 -- node /abs/path/to/Pentos/packages/mcp/dist/stdio.js

# Streamable HTTP at /mcp (HOST 127.0.0.1, PORT 8790); off loopback it needs PENTOS_MCP_TOKEN (Authorization: Bearer)
PENTOS_MCP_TOKEN=... node packages/mcp/dist/serve-http.js     # or: pnpm --filter @pentos/mcp start:http
```

The HTTP transport answers only to loopback `Host` headers on its port plus `PENTOS_MCP_PUBLIC_HOSTS`, and refuses a browser `Origin` outside that list (`403`), against DNS rebinding. Bound off loopback with a token and no public hosts listed, it accepts any `Host` and relies on the token. `PENTOS_MCP_ALLOW_PUBLIC=1` allows an off-loopback bind without a token (not recommended).

The key is read from `PENTOS_AGENT_KEY` and is never returned by a tool or written to a log; stdio logs go to stderr.

## Demo: TicketDrop, swarm and /live

TicketDrop is the demo service from spec 15, part of the same app: 20 tickets to "HARBOR Demo Night".

| Route | |
|---|---|
| `GET /events` | the event and tickets left |
| `POST /tickets` | Mode A: `X-Api-Key`, 2 per key. Mode B: Pentos (`tickets:buy`, cost 1; 2 per human per day, 2 per agent) |
| `GET /attendees` | Pentos only, scope `attendees:read` (the scrape scene's out-of-scope target) |
| `POST /admin/reset {mode, apiKeys?, agents?}` | `Authorization: Bearer $DEMO_ADMIN_TOKEN`: clears tickets, per-key counters, this service's quota keys and the `/live` grid; the listed keys are the run's grid allowlist |
| `POST /admin/receipt {epoch?}`, `POST /admin/event` | Same token: post an ended epoch's receipt now; push a tx to the `/live` feed or start the kill timer |
| `/live` | split screen for the big screen: sales counter, 50-cell agent grid (green / red with the refusal reason), on-chain tx feed with explorer links, kill-switch timer; "Replay recorded run" plays back a recorded devnet run |

The kill timer starts from the chain: at the `wasm-revoke_all` event the app's websocket sees, or at the broadcast time the swarm reports, whichever is earlier; with neither, at the first `epoch` / `revoked` refusal.

```bash
pnpm --filter @pentos/demo dev                     # http://localhost:3000/live (needs a registered service: pnpm devnet:service)
cd apps/demo
pnpm swarm --agents 50 --mode A                    # 50 API keys sweep all 20 tickets
pnpm swarm --agents 50 --mode B                    # 2 sold, 48 x human_quota_exhausted; the teammate still buys 2
pnpm swarm --agents 50 --pay 10000                 # 50 concurrent pays vs a 0.1 MEC cap: 10 land
pnpm swarm --scrape                                # 3 x scope_denied -> Report -> reputation -100
pnpm swarm --kill                                  # RevokeAll while all 50 probe: time until every one is refused
pnpm e2e                                           # all of it, three times, with assertions (below)
```

The swarm reads its agents from `apps/demo/agents.json` (`--agents-file` to change it): make them in the console (Agents → "TicketDrop demo preset", register, save the download there), and the swarm checks them on-chain and says what to do when they do not fit. It registers new agents only with `--register` (or `SWARM_REGISTER=1`, signing with `HUMAN_MNEMONIC`), writes the file with mode 0600 (gitignored), and never replaces an existing file without `--force`. `HUMAN_MNEMONIC` sits in a plaintext env file, so it is needed only for `--register`, `--pay` and a `--kill` sent from the script; without it, `--kill` waits for you to press "Stop all agents" in the console. Same-day reruns give the same numbers: the reset clears the quota keys, the pay scene sets the cap to today's spend + 0.1 MEC, and reports count once per service, human and day.

`pnpm --filter @pentos/demo e2e` builds the demo, starts the relayer, and runs the whole demo script three times (`E2E_RUNS`) against the env file in `PENTOS_ENV_FILE` (default `.env.devnet`). Each run registers and verifies its own service and 50 new agents. With `HUMAN_MNEMONIC` and `HUMAN2_MNEMONIC` unset, each run funds and binds fresh humans; with both set it reuses those two humans (binding them only if needed), which is required on ME testnet chain ids (`mechain_*`), where a fresh wallet has no ME ID. A counted report costs a reused human 100 reputation for good, so then only run 1 files the report, and the script first checks that the human's reputation covers all runs (`min_reputation` + 100 + 20 per kill switch). It asserts every number, checks that the outcomes are identical, takes `/live` screenshots (`apps/demo/.runs`), and writes `deployments/<chain>-runs.json` (`devnet-runs.json` on the local devnet). The MCP scene uses `@pentos/mcp` over an in-memory transport with one of the human's agents.

## Run records

Local devnet `pentos-devnet-1`, 2026-12-09 21:19 UTC. Contract `me1hnvfl0z2madv8k505msf9f4lztjtv9sh4pf5z4tjxpuded337unqjvdgep` (crate 0.3.0, code ID 6; store `4F7FAF027F14274CE92AF8902A84C8E6C448635E5B6BA29A4F5EBC0CDFC70D5A`, instantiate `1FD2F5D3B500DFD2988A9F0C36E12CA9174F391D6E0379E855200BEBF2E4E39E`), 30 s receipt epochs. These tables come from `deployments/devnet-runs.json`, which `pnpm --filter @pentos/demo e2e` writes; the landing page reads its numbers from the same file. Testnet records go here once ME Hub is reachable ([docs/RUNBOOK.md](docs/RUNBOOK.md) step 9).

Outcome, identical in all three runs:

| Scene | Result |
|---|---|
| Mode A (50 API keys x 2 tries) | 20 sold: 20 ok, 80 `sold_out` |
| Mode B (same human's 50 agents) | 2 ok, 48 `human_quota_exhausted`; teammate: ok, ok, human_quota_exhausted; 4 sold in total |
| MCP agent of the same human | 429 `human_quota_exhausted` |
| 50 concurrent pays of 0.01 MEC, cap 0.1 MEC | 10 ok, 40 `HumanCapExceeded`; spent 100000 umec |
| Scrape (3 x out of scope) | report counted, reputation 500 -> 400 |
| Receipt (Mode B's epoch, posted once it ended) | 2 humans, 4 units; my proof (2 units) verifies against the on-chain root |
| Kill switch | 50/50 refused at the gateway |

| Tx | Run 1 | Run 2 | Run 3 |
|---|---|---|---|
| BindPrincipal | `1D8FAFB4E279F194F809F78D88F041D375DDE3E3BA1D87F5D87E14F149BC1C48` | `61C6A4753ED689536700F44DE378E7CCBCD8EF4407FC2A1E61112023B3C822F0` | `64C677D1443A9A3ACFB57DFFF31952709F92C5CA603753D7D8D90A462FCBCBA4` |
| RegisterAgents x50 | `8347FD4C76D856993FCA9258E11C54329C827260BFAA4F047EB7319021309B83` | `6DE1274EC0571D3A74272639E0AB6B1FD79F2358106040B0C646CD768DAAA525` | `8827EB368AF18EFDDFE4A83C0A8181F9418950166A638E60DD8A9AA79A44AD6A` |
| RegisterService | `776009EC3647DF53256B07FFAA5E237501DD3FDC16B265BE0193215F51060B57` | `99657524FA6CA69A3965894FCBFC18B62928BAFD68B39ADB8E614A53227A904F` | `E19B4274E819B7207E05CE9CB9E135E3CFECE74BD7703CC211419B4B173E16A7` |
| VerifyService | `98C0C403AE9FCCA38DC2C3D7583A84A3B2A823DB50CD7FACE4296E996EF03FCF` | `F7C06425E758C2301E9DEE0F50F097E2993FA4E37CDA4537135BF9DFD03D94D0` | `8B858FA931E2CDFE56BAA8DAD6EBF878CE92EC84E10D713DCC2E8B635A3170F1` |
| PaySigned (one of the 10) | `E92D47573A8CFB7C5A72BF2D21A4D910FDDA171083358C4B7AECA487B1C482BB` | `B4F0B10A76274157162468933749BCEC9954C944AAD82D4FCC941106DF695DAF` | `37E17259D487653566594012D69E52C27C180BD78CB00E3E3904105748F85900` |
| Report (auto, 3 x scope_denied) | `5E4D8F0155DAF7A2DD3B5567885267CEF1EA0B039B6787FDFB85CEA747E53ADE` | `0732CD25CE28ED131285569DD430373ACCBE7231692C00F51333C162B2CBC9B5` | `52B6F2FDDB4E4CC48ED34022509AF71A4ECCF4D49F4746C72087317EF50F1C7F` |
| SubmitReceipt | `D291CA83F05A014B852384CB880292152484F35A163BB3F4499CD05531F68814` | `C1B2AF82F51938461AF85EE0DBD70359062D01766CB2344BD1FE17C00F35EBA5` | `BF8D96DE42E0C49D5B52DDE9B8B3882412BBC1D5B36E63221AC50C63657FA5B0` |
| RevokeAll | `2F281DFA7D8FFA8F88C7048B776983FF114EAEA09E8A7B95987826B0E716E68E` | `18A145A6849DE57D83ED73FA7BA897A6216238553806598C033F1807B44F8309` | `AB5E187801E70D572D2BEC52263219ACB71AF85E45EAD58419613AC0CA559D4E` |

| Timing (ms) | Run 1 | Run 2 | Run 3 |
|---|---|---|---|
| Mode A, 100 requests | 361 | 292 | 286 |
| Mode B, 53 requests | 553 | 666 | 605 |
| 50 concurrent pays, until all 50 settle | 1536 | 1435 | 1867 |
| RevokeAll broadcast to first refusal | 509 | 1068 | 550 |
| RevokeAll broadcast to all 50 refused | 770 | 1422 | 811 |

The kill-switch times run from the broadcast, so they include waiting for the block (about 1 s on the devnet). Gateways refuse an agent as soon as they see the RevokeAll event.

## License

MIT
