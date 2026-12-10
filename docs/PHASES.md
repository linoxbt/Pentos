# Pentos build phases

The spec (`docs/Pentos_Build_Spec.pdf`) divided into 8 phases. Each phase ends with
green tests and a commit. Every chain test runs on a local CosmWasm devnet (wasmd with ME Hub
settings). The ME testnet endpoints and the live ME ID lookup are checked in docs/RUNBOOK.md section 0.
The repo is on GitHub, and CI (`.github/workflows/ci.yml`) runs `pnpm lint`, `pnpm typecheck`,
`pnpm test:ts`, the web app build, clippy, `cargo test` and the wasm build with `cosmwasm-check`.
Status: `[ ]` todo, `[~]` in progress, `[x]` done.

## Phase 0: Foundation, contract hardening, local devnet  `[x]`
Spec 7, 8, 16, 19, 20 (M0, M1)
- [x] Monorepo scaffold, Rust 1.78 pin, hello smoke-test contract
- [x] Pentos contract: all execute/query/events/errors, T1-T12 + extras
- [x] `@pentos/shared` payloads, golden vectors shared with Rust
- [x] `scripts/keygen.ts`, `scripts/deploy.ts`
- [x] Contract hardening: verified-service reports (admin allowlist), one report strike per (service, owner, UTC day)
- [x] Independent review fixes (crate 0.3.0): reputation kept per DID (re-binding from another address keeps it), `DidUnbound` after admin `Unbind`, re-verification after a new gateway key or URL, detached owners' agents report `epoch`; gateway hard refusals, lookup lanes, `non_canonical_path`, case-insensitive route matching; SDK stops following redirects
- [x] Admin remediation tools (crate 0.4.0): `VoidReport`, `AllowRebind`, pinned `VerifyService` (`expect_*`), `Report { id }` query, `pnpm admin`
- [x] Audit fixes (crate 0.2.0): admin `Unbind`, two-step admin transfer (`ProposeAdmin` / `AcceptAdmin`), DID re-binding after `attested_until` + 1 day, agent key-possession signatures (`pentos/reg/v1`), `nonpayable` except `Deposit` / `PostBond`, high-S signatures rejected, receipts only for ended epochs, config and expiry bounds, `https` service URLs, cw2-guarded `migrate`, only revocations of valid agents count
- [x] Configurable bech32 prefix and denom (devnet vs ME Hub)
- [x] Local devnet: `wasmd` v0.43 (wasmvm 1.4) built with prefix `me`, denom `umec`, `scripts/devnet.sh`
- [x] Deploy hello + pentos to the devnet with `scripts/deploy.ts`; run records in `deployments/devnet.json`
- [x] `scripts/chain-smoke.ts`: real-tx bind, 50-agent batch (about 1.36M gas with 0.2.0's key-possession checks), 10/50 pays vs cap, RevokeAll (see docs/DEVNET.md)
- [x] `PENTOS_EPOCH_SECS` sets `epoch_secs` at deploy (fixed after instantiate); the devnet deploys with 30 s epochs

## Phase 1: Attestor service  `[x]`
Spec 6.3.1, 7.2, 9 (M2)
- [x] Fastify service: `POST /v1/attest`, `GET /v1/pubkey`, `GET /healthz`
- [x] ME ID lookup over ME Hub REST: `/metaearth/did/did?address=`, same semantics as `meta-earth-js-sdk` `getMeIdByAddress` (the package is unpublished on npm, E404 since Feb 2026), with the `QuerySubAccountDidResponse` sub-account fallback
- [x] Checks the DID status (`DID_STATUS_ACTIVE`), minimum KYC level and that the DID's address matches; anything unexpected fails closed (`502`)
- [x] `pnpm --filter @pentos/attestor probe:meid` to check the response shapes against the live chain (not yet possible: no ME endpoint, so the live lookup is untested)
- [x] Bech32 `me` validation, did_hash, 7-day expiry, signed bind payload
- [x] Rate limits (10/min/IP, 3/min per (IP, address)), proxy hops only when configured, pino logs without raw DID
- [x] Dev-only DID stub for the devnet (no DID module there): needs `PENTOS_DID_STUB=1` and refuses `mechain_*` chain IDs
- [x] Tests (vitest + inject), bind end to end on the devnet

## Phase 2: Agent SDK and gateway core  `[x]`
Spec 6.3.3, 11.1-11.5, 11.8, 11.9, 12 (M3)
- [x] `@pentos/agent`: generate, fromKey, discover, signed fetch, status, quota; checks the on-chain service URL origin matches the origin it calls (`ServiceVerificationError`; option `verifyService`, `PENTOS_VERIFY_SERVICE` in the MCP server)
- [x] `@pentos/gateway`: header parse, freshness, replay cache, signature, registry cache, policy routes and scopes, reputation and binding checks
- [x] RFC 8785 policy hash; refuse to boot on mismatch with chain
- [x] Atomic Lua quota (shared human + per agent), usage accounting, response headers, error JSON
- [x] Redis adapter: Upstash REST in prod, local Redis for dev and tests
- [x] Express/Fastify/Next adapters, `/.well-known/pentos.json`
- [x] Atomicity test: 200 concurrent requests from 50 agents never exceed quota
- [x] Devnet e2e: service registered on chain, real agents, quota shared per human, revoked agent refused
- [x] Hardening: LRU-bounded caches, generation counters so an in-flight read cannot undo a revoke, `unknown_agent` refused before the nonce is claimed, 1 MiB body cap (`413`), `body_not_allowed` on GET/HEAD, quota and usage in one atomic script with refunds on 5xx (`guard.settle()`), boot retry, 5 s / 8 s chain timeouts, JSON logs with `req_id` / `x-request-id`

## Phase 3: Vault payments and relayer  `[x]`
Spec 6.3.4, 10 (M4)
- [x] Relayer: shape checks, simulate, parsed contract errors, broadcast, per-agent mutex, sequence queue with recovery, RPC timeouts, balance monitor
- [x] Relayer limits: per-principal and per-agent tx/gas budgets (`429`), `RELAYER_MIN_AMOUNT`, self-pay refused by default, CORS required in production, proxy hop count
- [x] SDK `pay()` with nonce from chain, retry once on BadNonce
- [x] Devnet test: 50 concurrent pays vs 0.1 MEC cap, exactly 10 succeed

## Phase 4: Kill switch, receipts, reports  `[x]`
Spec 6.3.5, 6.3.6, 11.5-11.7 (M5)
- [x] CometBFT websocket subscription, event-driven cache eviction, 2 s poll fallback, fail closed after 30 s
- [x] Epoch receipts: Merkle tree (sorted leaves, sortPairs), SubmitReceipt, leaves stored, proof endpoint
- [x] Reports: evidence JSON, sha256, Report tx; auto-fire on 3 scope_denied in 60 s
- [x] Devnet test: revocation refused at the gateway in under 5 s, via websocket (demo e2e: first refusal 0.51 to 1.07 s and all 50 refused within 0.77 to 1.42 s of the broadcast; see README Run records)
- [x] Receipt lease lock and per-epoch usage snapshot, so a retry posts the same root; caches evicted on `principal_detach` / `principal_unbind`
- [x] Devnet test: receipt on-chain, proof verifies against the on-chain root; report counted only for a verified service, once per day

## Phase 5: Pentos MCP server  `[x]`
Spec 13 (M5)
- [x] Tools: pentos_whoami, pentos_discover, pentos_fetch, pentos_quota, pentos_pay
- [x] stdio and Streamable HTTP transports; key from env, never returned; PENTOS_ALLOWED_HOSTS
- [x] HTTP transport checks `Host` / `Origin` against loopback plus `PENTOS_MCP_PUBLIC_HOSTS` (DNS rebinding)
- [x] Bundled to `packages/mcp/dist/stdio.js` and `dist/serve-http.js`; not on npm yet, so run `node packages/mcp/dist/stdio.js`
- [x] Tests through an MCP client; pay refused without the scope

## Phase 6: Console  `[x]`
Spec 6.3.1-6.3.2, 14 (M2-M5 UI)
- [x] Next.js App Router, Tailwind, mobile-first 360 px, light theme with a violet accent; security headers and CSP
- [x] Keplr suggest chain, injected-provider detection, checked address shown
- [x] Screens: Bind, Agents (client keygen, batch 50, keys shown before broadcast with an "I saved the keys" checkbox, TicketDrop demo preset), Allowance, Usage (proofs), Kill switch

## Phase 7: Demo, end to end, submission docs  `[x]`
Spec 15, 21, 24, 25 (M6, M7)
- [x] TicketDrop: Mode A (per API key) and Mode B (Pentos), admin reset (tickets and quota keys); all demo state in the store (Redis/Upstash), `503 demo_not_configured` on serverless without one unless `DEMO_ALLOW_MEMORY_STORE=1`
- [x] `swarm.ts`: --mode A|B, --pay, --scrape, --kill; registers agents only with `--register` / `SWARM_REGISTER=1` and won't overwrite `agents.json` without `--force`; repeatable same-day runs
- [x] `/live` split screen: sales counter, 50-cell grid, tx feed, kill-switch timer (started from the chain event); "Replay recorded run"
- [x] Demo e2e on the devnet three times in a row with identical results; reads `PENTOS_ENV_FILE`, writes `deployments/<chain>-runs.json`, reuses pre-bound humans from `HUMAN_MNEMONIC` / `HUMAN2_MNEMONIC` (required on `mechain_*`)
- [x] Root `pnpm lint` (ESLint flat config), `pnpm typecheck` (includes `scripts/`), `pnpm test:ts`, CI
- [x] README run records, submission description, testnet runbook (the testnet run itself waits for an ME endpoint)
