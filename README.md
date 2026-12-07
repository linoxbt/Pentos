# Pentos

**50 agents. 1 human. 1 shared quota.**

Pentos binds AI agents to the verified human who answers for them. Each agent key is registered on ME Hub under one ME ID, and every service that runs the Pentos gateway counts usage, spending and accountability per human, not per agent. One person with 50 agents gets one shared quota, one shared spending cap and one kill switch.

Built for MetaEarth Hackathon 2026: HARBOR (AI and Trust Infrastructure), on ME Hub testnet `mechain_400-1`. Full spec: [`docs/Pentos_Build_Spec.pdf`](docs/Pentos_Build_Spec.pdf).

## Status

| Milestone | State |
|---|---|
| M0 Setup: monorepo, toolchain, hello contract | Done on the local devnet (wasmvm 1.4). ME testnet pending RPC endpoint + funded deployer |
| M1 Contract core | Done: T1 to T12 + extras pass; deployed and smoke-tested on the local devnet |
| M2 Attestor + console Bind/Agents | Attestor done (unit + devnet e2e bind). Console Bind/Agents done (devnet smoke in Chromium) |
| M3 Gateway, SDK, TicketDrop A/B, swarm | Gateway + agent SDK done (unit, real-Redis atomicity, adapters, devnet e2e). TicketDrop/swarm in Phase 7 |
| M4 Vault/PaySigned in relayer + Allowance | Relayer + SDK `pay()` done (unit + devnet: 50 concurrent pays, exactly 10 land). Allowance screen done |
| M5 Receipts, reports, kill switch, MCP | Kill switch (websocket, ~0.1-0.5 s from broadcast on the devnet), receipts + proofs, reports, MCP server (stdio + Streamable HTTP), console Usage (in-browser proof check) and Kill screens done |
| M6 /live + README run records | Not started |

## Repository layout

```
contracts/pentos/     CosmWasm contract (Rust): principals, agents, vault, services, receipts, reports
contracts/hello/      M0 smoke-test counter contract
packages/shared/      Canonical payloads + signing (TS), chain config, contract types, golden vectors
packages/agent/       @pentos/agent SDK: keys, signed fetch, discover, status, quota
packages/gateway/     @pentos/gateway: pipeline, policy hash, atomic Lua quota, Express/Fastify/Next adapters
packages/mcp/         @pentos/mcp server (stdio + Streamable HTTP)
services/attestor/    ME ID attestor (Fastify)
services/relayer/     PaySigned relayer (Fastify): simulate, ordered broadcast, parsed contract errors
apps/console/         Next.js console: Bind, Agents, Allowance, Usage, Kill switch
apps/demo/            TicketDrop + swarm + /live   (placeholder)
scripts/              keygen.ts, deploy.ts
deployments/          testnet.json run records (written by deploy.ts)
docs/                 Build spec
```

## Prerequisites

- Rust via rustup. `rust-toolchain.toml` pins **1.78.0** with the `wasm32-unknown-unknown` target
- Docker (for `cosmwasm/optimizer:0.17.0`)
- `cosmwasm-check` 1.5: `cargo +1.78.0 install cosmwasm-check --version "~1.5" --locked`
- Node 20+ and pnpm (`corepack enable pnpm`)

## Quickstart

```bash
pnpm install
pnpm test                # vitest (shared) + cargo test (contracts)
pnpm build:contract      # optimizer -> artifacts/pentos.wasm, artifacts/hello.wasm
pnpm check:contract      # wasmvm 1.4 capability check
```

### M0 smoke test on ME Hub (do this before deploying pentos)

1. `cp .env.example .env`, then set `PENTOS_RPC` and `DEPLOYER_MNEMONIC` (fund the deployer from the faucet).
2. `pnpm build:contract`
3. `pnpm chain:hello`: uploads, instantiates, executes `increment` once and checks the count.

If the Hub rejects the optimizer build (bulk-memory / reference-types opcodes, capability mismatch), the raw build from Rust 1.78 also passes `cosmwasm-check`:

```bash
RUSTFLAGS='-C link-arg=-s' cargo build --release --lib --target wasm32-unknown-unknown
pnpm chain:hello --wasm target/wasm32-unknown-unknown/release/hello.wasm
```

### Deploy pentos (M1)

1. `pnpm keygen` for the attestor key. Put `ATTESTOR_PRIVATE_KEY` in `.env` (and later only in Railway).
2. `pnpm chain:deploy`: uploads `artifacts/pentos.wasm`, instantiates with `epoch_secs 600`, `bind_ttl_max_secs 604800`, `max_agents_per_principal 100`, then writes `deployments/testnet.json` and `PENTOS_CONTRACT` / `PENTOS_CODE_ID` into `.env`.

Generate JSON schemas with `pnpm schema` (written to `schema/`).

## Contract

All of spec section 8: 17 execute messages, 10 queries, `wasm-*` events per 8.7, error names per 8.8, reputation per 8.9.

**Signing.** Every signature is secp256k1 over `sha256(utf8(payload))`, 64-byte compact low-S, hex. The payloads are domain-separated and carry the chain ID and contract address:

```
bind:    pentos/bind/v1|{chain_id}|{contract}|{owner}|{did_hash}|{expiry}
pay:     pentos/pay/v1|{chain_id}|{contract}|{agent_pubkey}|{to}|{amount}|{nonce}|{expiry}
request: pentos/req/v1|{service_id}|{METHOD}|{path_and_query}|{sha256(body)}|{ts}|{nonce}
did:     did_hash = sha256("pentos/did/v1|" + did)
leaf:    sha256("pentos/leaf/v1|" + did_hash + "|" + units)
```

Builders live in `packages/shared/src/payloads.ts` (TS) and `contracts/pentos/src/sig.rs` (Rust). `packages/shared/test/golden.json` is checked by both test suites, including byte-identical RFC 6979 signatures. Regenerate it only for an intentional format change: `pnpm golden`.

### Local devnet

See [docs/DEVNET.md](docs/DEVNET.md): a local `wasmd` v0.43 (wasmvm 1.4) chain with prefix `me`, used for every end-to-end test until the ME testnet endpoints are confirmed. The build plan is in [docs/PHASES.md](docs/PHASES.md).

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

## Console

`apps/console` is the human's app (spec 14): Next.js App Router, Tailwind and CosmJS, dark, built for a 360 px screen in the ME Pass browser or desktop Keplr.

| Screen | What it does |
|---|---|
| Bind | Shows the address being checked and its ME ID status; Bind or Refresh (attestor, then `BindPrincipal` / `RefreshBinding`) |
| Agents | Keys generated in the browser, 1 to 50 per transaction, private keys shown once with an `agents.json` download; filter, edit, revoke |
| Allowance | Vault and wallet balance, today's spend against the shared cap, deposit / withdraw / set cap, recent payments |
| Usage | Reputation; per service: units used today vs quota, recent receipts, and "check mine", which verifies the gateway's Merkle proof in the browser against the on-chain root |
| Kill | Active agent count, last kill switch, and the big red button (`RevokeAll`, with a confirm step) |

Wallets: an injected ME Pass provider if present, Keplr or Leap otherwise, after `experimentalSuggestChain`. A mnemonic signer exists for the local devnet only (`NEXT_PUBLIC_PENTOS_DEV_SIGNER=1`) and is refused on `mechain_*` chain IDs. Configuration is in `apps/console/.env.example`.

```bash
pnpm --filter @pentos/console dev     # http://localhost:3100
pnpm --filter @pentos/console e2e     # devnet smoke: bind, 3 agents, cap, deposit, usage, kill switch in Chromium at 360 px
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

## License

MIT
