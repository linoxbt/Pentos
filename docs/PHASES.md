# Pentos build phases

The spec (`docs/Pentos_Build_Spec.pdf`) divided into 8 phases. Each phase ends with
green tests and a local commit. Work runs entirely in the local environment
(local `wasmd` devnet, no pushes). Status: `[ ]` todo, `[~]` in progress, `[x]` done.

## Phase 0: Foundation, contract hardening, local devnet  `[x]`
Spec 7, 8, 16, 19, 20 (M0, M1)
- [x] Monorepo scaffold, Rust 1.78 pin, hello smoke-test contract
- [x] Pentos contract: all execute/query/events/errors, T1-T12 + extras
- [x] `@pentos/shared` payloads, golden vectors shared with Rust
- [x] `scripts/keygen.ts`, `scripts/deploy.ts`
- [x] Contract hardening: verified-service reports (admin allowlist), one report strike per (service, owner, UTC day)
- [x] Configurable bech32 prefix and denom (devnet vs ME Hub)
- [x] Local devnet: `wasmd` v0.43 (wasmvm 1.4) built with prefix `me`, denom `umec`, `scripts/devnet.sh`
- [x] Deploy hello + pentos to the devnet with `scripts/deploy.ts`; run records in `deployments/devnet.json`
- [x] `scripts/chain-smoke.ts`: real-tx bind, 50-agent batch (1.26M gas), 10/50 pays vs cap, RevokeAll (see docs/DEVNET.md)

## Phase 1: Attestor service  `[x]`
Spec 6.3.1, 7.2, 9 (M2)
- [x] Fastify service: `POST /v1/attest`, `GET /v1/pubkey`, `GET /healthz`
- [x] ME ID lookup: `/metaearth/did/did?address=`, same semantics as `meta-earth-js-sdk` `getMeIdByAddress` (package unpublished from npm, Feb 2026)
- [x] Bech32 `me` validation, did_hash, 7-day expiry, signed bind payload
- [x] Rate limits (10/min/IP, 3/min/address), pino logs without raw DID
- [x] Dev-only DID stub for the devnet (no DID module there), never used against ME Hub
- [x] Tests (vitest + inject), bind end to end on the devnet

## Phase 2: Agent SDK and gateway core  `[x]`
Spec 6.3.3, 11.1-11.5, 11.8, 11.9, 12 (M3)
- [x] `@pentos/agent`: generate, fromKey, discover, signed fetch, status, quota
- [x] `@pentos/gateway`: header parse, freshness, replay cache, signature, registry cache, policy routes and scopes, reputation and binding checks
- [x] RFC 8785 policy hash; refuse to boot on mismatch with chain
- [x] Atomic Lua quota (shared human + per agent), usage accounting, response headers, error JSON
- [x] Redis adapter: Upstash REST in prod, local Redis for dev and tests
- [x] Express/Fastify/Next adapters, `/.well-known/pentos.json`
- [x] Atomicity test: 200 concurrent requests from 50 agents never exceed quota
- [x] Devnet e2e: service registered on chain, real agents, quota shared per human, revoked agent refused

## Phase 3: Vault payments and relayer  `[x]`
Spec 6.3.4, 10 (M4)
- [x] Relayer: shape checks, simulate, parsed contract errors, broadcast, per-agent mutex, sequence queue, balance alerts
- [x] SDK `pay()` with nonce from chain, retry once on BadNonce
- [x] Devnet test: 50 concurrent pays vs 0.1 MEC cap, exactly 10 succeed

## Phase 4: Kill switch, receipts, reports  `[x]`
Spec 6.3.5, 6.3.6, 11.5-11.7 (M5)
- [x] CometBFT websocket subscription, event-driven cache eviction, 2 s poll fallback, fail closed after 30 s
- [x] Epoch receipts: Merkle tree (sorted leaves, sortPairs), SubmitReceipt, leaves stored, proof endpoint
- [x] Reports: evidence JSON, sha256, Report tx; auto-fire on 3 scope_denied in 60 s
- [x] Devnet test: revocation refused at the gateway in under 5 s (measured 80-540 ms from broadcast, via websocket)
- [x] Devnet test: receipt on-chain, proof verifies against the on-chain root; report counted only for a verified service, once per day

## Phase 5: Pentos MCP server  `[x]`
Spec 13 (M5)
- [x] Tools: pentos_whoami, pentos_discover, pentos_fetch, pentos_quota, pentos_pay
- [x] stdio and Streamable HTTP transports; key from env, never returned; PENTOS_ALLOWED_HOSTS
- [x] Tests through an MCP client; pay refused without the scope

## Phase 6: Console  `[~]`
Spec 6.3.1-6.3.2, 14 (M2-M5 UI)
- [ ] Next.js App Router, Tailwind, mobile-first 360 px, dark
- [ ] Keplr suggest chain, injected-provider detection, checked address shown
- [ ] Screens: Bind, Agents (client keygen, batch 50, key shown once), Allowance, Usage (proofs), Kill switch

## Phase 7: Demo, end to end, submission docs  `[ ]`
Spec 15, 21, 24, 25 (M6, M7)
- [ ] TicketDrop: Mode A (per API key) and Mode B (Pentos), admin reset (tickets and quota keys)
- [ ] `swarm.ts`: --mode A|B, --pay, --scrape; repeatable same-day runs
- [ ] `/live` split screen: sales counter, 50-cell grid, tx feed, kill-switch timer
- [ ] `pnpm e2e` on the devnet three times in a row with identical results
- [ ] README run records, submission description, testnet runbook
