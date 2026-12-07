# Pentos

**50 agents. 1 human. 1 shared quota.**

Pentos binds AI agents to the verified human who answers for them. Each agent key is registered on ME Hub under one ME ID, and every service that runs the Pentos gateway counts usage, spending and accountability per human, not per agent. One person with 50 agents gets one shared quota, one shared spending cap and one kill switch.

Built for MetaEarth Hackathon 2026: HARBOR (AI and Trust Infrastructure), on ME Hub testnet `mechain_400-1`. Full spec: [`docs/Pentos_Build_Spec.pdf`](docs/Pentos_Build_Spec.pdf).

## Status

| Milestone | State |
|---|---|
| M0 Setup: monorepo, toolchain, hello contract | Done on the local devnet (wasmvm 1.4). ME testnet pending RPC endpoint + funded deployer |
| M1 Contract core | Done: T1 to T12 + extras pass; deployed and smoke-tested on the local devnet |
| M2 Attestor + console Bind/Agents | Attestor done (unit + devnet e2e bind). Console not started |
| M3 Gateway, SDK, TicketDrop A/B, swarm | Not started |
| M4 Vault/PaySigned in relayer + Allowance | Contract side done; relayer not started |
| M5 Receipts, reports, kill switch, MCP | Contract side done; gateway/MCP not started |
| M6 /live + README run records | Not started |

## Repository layout

```
contracts/pentos/     CosmWasm contract (Rust): principals, agents, vault, services, receipts, reports
contracts/hello/      M0 smoke-test counter contract
packages/shared/      Canonical payloads + signing (TS), chain config, contract types, golden vectors
packages/agent/       @pentos/agent SDK            (placeholder)
packages/gateway/     @pentos/gateway middleware   (placeholder)
packages/mcp/         @pentos/mcp server           (placeholder)
services/attestor/    ME ID attestor (Fastify)
services/relayer/     PaySigned relayer            (placeholder)
apps/console/         Human console (Next.js)      (placeholder)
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

### Where this differs from the spec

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

## License

MIT
