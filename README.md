# Pentos

**50 agents. 1 human. 1 shared quota.**

Pentos binds AI agents to the verified human who answers for them. Each agent key is registered on ME Hub under one ME ID, and every service that runs the Pentos gateway counts usage, spending and accountability per human, not per agent. One person with 50 agents gets one shared quota, one shared spending cap and one kill switch.

Built for MetaEarth Hackathon 2026: HARBOR (AI and Trust Infrastructure), for ME Hub testnet `mechain_400-1`. Nothing has run on the ME testnet yet: ME has not published a testnet RPC endpoint, so every run below is on a local CosmWasm devnet (wasmd with ME Hub settings), and the live ME ID lookup is untested against a real chain. Full spec: [`docs/Pentos_Build_Spec.pdf`](docs/Pentos_Build_Spec.pdf).

## Status

| Milestone | State |
|---|---|
| M0 Setup: monorepo, toolchain, hello contract | Done on the local devnet (wasmvm 1.4). Not run on the ME testnet: no RPC endpoint from ME yet, no funded deployer |
| M1 Contract core | Done: contract 0.2.0 (T1 to T12, extras and the audit fixes) passes its tests; deployed and smoke-tested on the local devnet |
| M2 Attestor + console Bind/Agents | Attestor done (unit tests + devnet e2e bind with the DID stub; the ME Hub DID lookup has not been tried against a real chain). Console Bind/Agents done (devnet smoke in Chromium) |
| M3 Gateway, SDK, TicketDrop A/B, swarm | Done: gateway + agent SDK (unit, real-Redis atomicity, adapters), TicketDrop Mode A sweeps 20, Mode B sells exactly 2 and refuses 48 with `human_quota_exhausted` (devnet e2e x3) |
| M4 Vault/PaySigned in relayer + Allowance | Relayer + SDK `pay()` done (unit + devnet: 50 concurrent pays, exactly 10 land). Allowance screen done |
| M5 Receipts, reports, kill switch, MCP | Kill switch (websocket; on the devnet the first agent is refused 0.34 to 0.81 s after the broadcast, see Run records), receipts + proofs, reports, MCP server (stdio + Streamable HTTP), console Usage (in-browser proof check) and Kill screens done |
| M6 /live + README run records | `/live` done (with a replay of a recorded run); devnet run records below; deployed as one Netlify site with no chain, attestor, relayer or Redis connected. Testnet records and the video wait on ME Hub endpoints ([docs/RUNBOOK.md](docs/RUNBOOK.md)) |

## Repository layout

| Path | What it is |
|---|---|
| `contracts/pentos/` | The CosmWasm contract (Rust, crate 0.2.0): principals, agents, vault, services, receipts, reports |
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

CI (`.github/workflows/ci.yml`) runs lint, typecheck, `pnpm test:ts` and the web build, and in a second job clippy, `cargo test`, the raw wasm build and `cosmwasm-check`. Every variable the code reads is listed in `.env.example`.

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

All of spec section 8 plus the audit fixes (crate 0.2.0): 21 execute messages, 12 queries, `wasm-*` events per 8.7, error names per 8.8, reputation per 8.9. The messages added to the spec are `Unbind` (admin), `ProposeAdmin` / `AcceptAdmin` (two-step admin transfer) and `VerifyService` (admin); the queries added are `AgentSpend` and `PendingAdmin`. Every error is listed in [docs/ERRORS.md](docs/ERRORS.md).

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

Tests: `pnpm --filter @pentos/gateway test` (every error code, boot check, Express/Fastify over HTTP, 200 concurrent requests from 50 agents against a real `redis-server`, event eviction, polling fallback, fail closed, Merkle proofs, reports), and `pnpm e2e` for every devnet suite in turn (bind, gateway, kill switch, receipts, reports, 50-agent pay).

The guard also runs the rest of spec 11:

- **Kill switch (11.5).** With `chain.ws` set, the guard subscribes to `tm.event='Tx' AND execute._contract_address='<pentos>'` and evicts cached agents on `wasm-revoke_all`, `wasm-agent_revoke`, `wasm-agent_update`, `wasm-agent_register`, `wasm-principal_bind`, `wasm-principal_refresh` and `wasm-report`. Measured on the devnet: RevokeAll is refused at the gateway 80 to 540 ms after the human broadcasts it. While the websocket is down, agents active in the last 60 s are re-read every 2 s; with neither working for 30 s the guard answers `503 registry_unavailable`.
- **Receipts (11.6).** With `operator` set, each closed epoch's usage becomes a sorted-leaf, sortPairs sha256 Merkle tree; the guard stores the leaves for 30 days, posts `SubmitReceipt`, and serves `GET /pentos/v1/proof/{epoch}/{did_hash}` → `{units, leaf, proof[], root}`. `verifyProof(leaf, proof, root)` checks it against `Receipt.merkle_root`. Empty epochs are skipped; `receipts.epochSecs` must equal the contract's `epoch_secs` (checked at boot).
- **Reports (11.7).** `guard.report({ agent, reason, evidence })` stores RFC 8785 canonical evidence JSON (retrievable with `guard.evidence(hash)`), and submits `Report` with its sha256. Three `scope_denied` from one agent within 60 s fire a report automatically, at most once per agent per 10 minutes. Error codes are documented in [docs/ERRORS.md](docs/ERRORS.md).

Gateway choices the spec leaves open:

- **Signature before replay.** The pipeline verifies the signature before `SET NX` on the nonce (spec 11.1 lists replay first), so forged requests cannot burn an agent's nonces or fill Redis.
- **Quota probe.** `HEAD /pentos/v1/quota` (any HEAD on a route the policy does not cover) is a signed probe that returns `204` with the quota headers and consumes nothing; `PentosAgent.quota()` uses it. Errors on HEAD carry the code in `X-Pentos-Error`.
- **Lua script** is the spec 11.4 script, extended to return the agent counter too and to skip the writes when the cost is 0 (cost-0 reads keep working after the quota runs out).
- **Fail closed.** A cached registry entry is served for at most 30 s past its TTL while the chain is unreachable, then `503 registry_unavailable`. An evicted entry (revoke event) is never served stale.
- **`PENTOS_WS`** may end in `/websocket` or not: CosmJS appends `/websocket` itself, so the guard strips it (otherwise the subscription silently never connects).
- **Extra evictions:** `wasm-agent_register` (a key cached as unknown works at once), `wasm-principal_refresh` and `wasm-report` (reputation may have changed).
- **Route keys** support `:param` segments and a trailing `/*`. Scopes and service ids use the contract's character rules so any valid policy can be registered.

## Relayer

`POST /v1/pay {agent_pubkey, to, amount, nonce, expiry, sig}` returns `200 {tx_hash, height, gas_used}`, `400 {reason}` with the contract error (`HumanCapExceeded`, `BadNonce`, `AgentCapExceeded`, ...) or `invalid_intent {field}`, `429` (`rate_limited`, `agent_busy`), `502 chain_unavailable` or `504 tx_timeout`. `GET /v1/status` returns `{relayer_address, balance_umec, chain_id}`. Agents call it through `PentosAgent.pay({ to, amount })`, which reads the nonce from the chain and retries once on `BadNonce`.

```bash
PENTOS_ENV_FILE=../../.env.devnet pnpm --filter @pentos/relayer start   # local devnet
pnpm --filter @pentos/relayer e2e                                       # 50 agents vs a 0.1 MEC cap
```

Measured on the devnet: 50 concurrent pays from 50 agents of one human finish in about 1.5 s, within one or two blocks: 10 land and 40 return `HumanCapExceeded`.

Relayer choices the spec leaves open:

- **Simulator account.** The SDK 0.47 ante handler checks the signer's sequence during simulation against check state, which moves with every pending relayer tx, so simulating as the relayer while it broadcasts fails with `account sequence mismatch`. Simulations run as a second key from the same mnemonic (HD index 1), which never sends and is created on-chain with 1 umec at boot. `PaySigned` does not depend on the sender, so gas and contract checks are identical, and simulation stays parallel. Only signing and `broadcast_tx_sync` go through the single p-queue, with a locally tracked sequence (resynced on mismatch or timeout).
- **Simulation sees the last block only** (CheckTx does not run wasm). When 50 pays race, intents that pass simulation in the same block still revert on-chain with `HumanCapExceeded`; the relayer waits for the block and returns that error with the `tx_hash`. The relayer pays gas for those, which the spec's demo note expects.
- **Local signature check** before simulating, so forged or malformed intents never reach the chain.
- **Per-agent mutex** holds until the tx is in a block, so an agent's next intent simulates against its updated nonce. More than 5 intents waiting behind one agent get `429 agent_busy`.

### Where the contract differs from the spec

- **`agent_count` counts agents valid at the current epoch.** `RevokeAgent` decrements it and `RevokeAll` resets it to 0. Otherwise a human who re-runs the demo hits `max_agents_per_principal` after two rounds of 50.
- **`AddressAlreadyBound` error (new).** An address already bound to one DID can't bind a second one.
- **`InvalidField { field }` and `InsufficientBond` errors (new),** for shape validation and bond withdrawals.
- **`Service.gateway_pubkey` is stored as hex,** not `Binary`, to match `/.well-known/pentos.json`.
- **Validity reasons also include `scope`** (`AgentInvalid { reason: "scope" }`) when an agent without `pay` tries to pay.
- **Lazy pruning:** each payment removes that agent's previous-day spend entry.

- **Report griefing fix.** `RegisterService` is permissionless, so only services the admin marks verified (`VerifyService`, new) affect reputation, and at most one strike per (service, owner, UTC day). Every report is still stored and emitted, with `counted=true|false`.
- **Repeatable demo.** With one strike per day, three same-day demo runs leave the demo human at 340, above `min_reputation: 300` (tested). The pay scene sets the cap to "spent today + 0.1 MEC", so "exactly 10 succeed" repeats.

### Open items

- **MEC decimals.** The demo amounts assume 6 decimals (0.01 MEC = 10000 umec). Set `PENTOS_MEC_DECIMALS` once confirmed, and derive amounts with `toBaseUnits`.

## Web app

Everything a person opens lives in one Next.js app, `apps/demo`, at one URL (deployed: https://pentos-app.netlify.app; chain actions wait for the ME testnet):

| Path | |
|---|---|
| `/` | Landing page: what Pentos is, how it works, the recorded devnet runs |
| `/console/...` | The console (below) |
| `/ticketdrop`, `/live` | The TicketDrop demo and its big-screen view (see Demo) |
| `/tickets`, `/events`, `/attendees`, `/.well-known/pentos.json`, `/pentos/v1/*` | TicketDrop's API and Pentos gateway routes, at the origin root where agents expect them |

```bash
pnpm --filter @pentos/demo dev        # http://localhost:3000
```

## Console

`/console` is the human's app (spec 14): Next.js App Router, Tailwind and CosmJS, dark, built for a 360 px screen in the ME Pass browser or desktop Keplr.

| Screen | What it does |
|---|---|
| Bind | Shows the address being checked and its ME ID status; Bind or Refresh (attestor, then `BindPrincipal` / `RefreshBinding`) |
| Agents | Keys generated in the browser, 1 to 50 per transaction, private keys shown once with an `agents.json` download; filter, edit, revoke |
| Allowance | Vault and wallet balance, today's spend against the shared cap, deposit / withdraw / set cap, recent payments |
| Usage | Reputation; per service: units used today vs quota, recent receipts, and "check mine", which verifies the gateway's Merkle proof in the browser against the on-chain root |
| Kill | Active agent count, last kill switch, and the big red button (`RevokeAll`, with a confirm step) |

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

There are no register, revoke, update or withdraw tools: those need the human's signature, so a model can never widen its own permissions. Requests go only to hosts in `PENTOS_ALLOWED_HOSTS` (`host`, `host:port`, or `*.domain`), and the model cannot set `X-Pentos-*` headers.

```bash
# stdio (Claude Code, Claude Desktop, ...)
claude mcp add pentos -e PENTOS_AGENT_KEY=<hex> -e PENTOS_RPC=http://127.0.0.1:26657 \
  -e PENTOS_CONTRACT=me1... -e PENTOS_CHAIN_ID=pentos-devnet-1 -e PENTOS_RELAYER_URL=http://127.0.0.1:8788 \
  -e PENTOS_ALLOWED_HOSTS=localhost:3000 -- pnpm --dir packages/mcp exec tsx src/stdio.ts

# Streamable HTTP at /mcp (port 8790); off loopback it needs PENTOS_MCP_TOKEN (Authorization: Bearer)
PENTOS_MCP_TOKEN=... pnpm --filter @pentos/mcp start:http
```

The key is read from `PENTOS_AGENT_KEY` and is never returned by a tool or written to a log; stdio logs go to stderr.

## Demo: TicketDrop, swarm and /live

TicketDrop is the demo service from spec 15, part of the same app: 20 tickets to "HARBOR Demo Night".

| Route | |
|---|---|
| `GET /events` | the event and tickets left |
| `POST /tickets` | Mode A: `X-Api-Key`, 2 per key. Mode B: Pentos (`tickets:buy`, cost 1; 2 per human per day, 2 per agent) |
| `GET /attendees` | Pentos only, scope `attendees:read` (the scrape scene's out-of-scope target) |
| `POST /admin/reset {mode}` | `Authorization: Bearer $DEMO_ADMIN_TOKEN`: clears tickets, per-key counters and this service's quota keys |
| `/live` | split screen for the big screen: sales counter, 50-cell agent grid (green / red with the refusal reason), on-chain tx feed with explorer links, kill-switch timer |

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

Agents are kept in `apps/demo/agents.json` (mode 0600, gitignored) and reused while valid. Same-day reruns give the same numbers: the reset clears the quota keys, the pay scene sets the cap to today's spend + 0.1 MEC, and reports count once per service, human and day.

`pnpm --filter @pentos/demo e2e` builds the demo, starts the relayer, and runs the whole demo script three times on the devnet. Each run registers and verifies its own service and binds fresh humans, so runs don't depend on each other. It asserts every number, checks that the three outcomes are identical, takes `/live` screenshots (`apps/demo/.runs`), and writes `deployments/devnet-runs.json`. The MCP scene uses `@pentos/mcp` over an in-memory transport with one of the human's agents.

## Run records

Local devnet `pentos-devnet-1`, 2026-12-09 20:25 UTC. Contract `me1kj8q8g2pmhnagmfepp9jh9g2mda7gzd0m5zdq0s08ulvac8ck4dqewkvd0` (code ID 4; store `3C7DACE2EA2F57836941A1492730C75EE188E0E71F705C297F15C35B3E913A4D`, instantiate `A7C7B65E063C22C8339A0080698F81EE0590DB5D6D948D81E0AC2A080D69B7FB`), 30 s receipt epochs. These records are regenerated by `pnpm --filter @pentos/demo e2e`, and the landing page reads its numbers from the same file. Testnet records go here once ME Hub is reachable ([docs/RUNBOOK.md](docs/RUNBOOK.md) step 9).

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
| BindPrincipal | `F6812454789B7E640FB1E2D4E7DE12390878C18B59852D0A91ABB1AD17D62FB2` | `6BFD7A3CCB34C08400E308D6588EF319D4871F668AA24A4D003B8F6DE8AB9A97` | `6B54777150525EDF612CFC9663822ECFF23B5E909E4E0C1FAECC712AC09F670D` |
| RegisterAgents x50 | `47D455B09254CBE9DD90C691A639336C6237A2AC9CE16DDA28058C96A30686A3` | `5F03767BD05AB4413BD5F1BE76287BF003E61879CF51A9F6543C7022A84956A0` | `ADB5B6A66556B3E63B3C286029239EDB2CAA5380C35CD09625912C03D872FB6E` |
| RegisterService | `D64C150E7051591453681D2523BBB7BA9572968BBA0D3AED70061EFEB7CBD6CF` | `F12835F68FDACC3B0A9A520CB325526DD29F29095A47C18D1A6533BFC006FD7C` | `97F5819E7F1473C8A60D3FE2D637A7D194FC5E6CC0FB408C19A1B273D1D6A831` |
| VerifyService | `DB98C1F25E7A551FE3C2E876C3D7BB06D4351CEEED9B1E1DDB8C53E1AB0A6810` | `D6F36EC255BE1B90B57C793B16EB9426522D304933C91B9B8B0352F2C1A0D217` | `67A216B1CEE5F4534579D529D34F0A5B54E46AA11C41D0D1D7CA83DED9D4CA2D` |
| PaySigned (one of the 10) | `4874714876B6454B8FF554F46722051822A4FA7124C328CC4ADD17CE9473E5B0` | `B7F024742D89A852E5DE0D552B47173AA9E9E458CA16CECB3DA07E9C80A0AE19` | `40E249044BBA63D74686DE30AA41ABD070918CDB2FA776A56D751843BF8A1A0E` |
| Report (auto, 3 x scope_denied) | `5FCD930ABAA0ADE35E7F083266FF872AD78E8C1EC23AF5D433A85B790186919A` | `EA512D87B0516CFE234429D87F165DF869E2C95915971B6DF74C5D1CBBE90874` | `0EF56F15090083AFACD0D971F298B2973588AC1293BEB4CC96D5F46C53AC461E` |
| SubmitReceipt | `7014B38A19454BB9EA4F9A5953FFD7A57DA7023699DA421566ABCD963F12BDC4` | `C87A7091E76FE40B30DF0CBA38E51A906600AABE674776447A757465BC373496` | `61358F7E3961C5BD8E2065A22D7E104155666E09CE9B6D127B00C77140D2F77F` |
| RevokeAll | `B93CC55E47E8A4E736EA4D05F1891EE1C53FDBC4804641FAD657A2C1CE5880E2` | `3D4ED970580917B8367DCDA51C13CBFE9C749689579475E625A840C87772307E` | `F31B25712C35AF2F4AD308C670233DB89571ECDD51F87D66C079F50E68BC2C27` |

| Timing (ms) | Run 1 | Run 2 | Run 3 |
|---|---|---|---|
| Mode A, 100 requests | 286 | 316 | 253 |
| Mode B, 53 requests | 637 | 747 | 540 |
| 50 concurrent pays, until all 50 settle | 1460 | 2013 | 1351 |
| RevokeAll broadcast to first refusal | 806 | 342 | 762 |
| RevokeAll broadcast to all 50 refused | 1066 | 644 | 1031 |

The kill-switch times run from the broadcast, so they include waiting for the block (about 1 s on the devnet). Gateways refuse an agent as soon as they see the RevokeAll event.

## License

MIT
