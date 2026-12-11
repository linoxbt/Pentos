# Pentos

**Every AI agent answers to a human.**

[![CI](https://github.com/linoxbt/Pentos/actions/workflows/ci.yml/badge.svg)](https://github.com/linoxbt/Pentos/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
![Network: ME Hub testnet](https://img.shields.io/badge/ME%20Hub-mechain__400--1-7c3aed)

Pentos is accountability infrastructure for AI agents on [ME Hub](https://www.mec.me). It binds every agent key to the verified human (ME ID) who answers for it, so services can apply quotas, spending limits and reputation **per human instead of per key**. One person running 50 agents gets one shared quota, one shared spending cap and one kill switch that stops all of them in about a second.

Built for **MetaEarth Hackathon 2026, HARBOR track (AI and Trust Infrastructure)**.

| | |
|---|---|
| **Live app** | https://pentos-linoxbt1.vercel.app (console at [`/console`](https://pentos-linoxbt1.vercel.app/console), demo at [`/live`](https://pentos-linoxbt1.vercel.app/live)) |
| **Network** | ME Hub testnet `mechain_400-1` |
| **Contract** | `me1z6lp7ddyvdcufvm4rw2xe2ppsgctvymjrk0n6anprxchu0ult2kstwnk5j` (crate 0.4.0, code ID 100) |
| **Spec** | [`docs/Pentos_Build_Spec.pdf`](docs/Pentos_Build_Spec.pdf) |

---

## Contents

- [The problem](#the-problem)
- [How Pentos works](#how-pentos-works)
- [Features](#features)
- [Architecture](#architecture)
- [Live deployment](#live-deployment)
- [Getting started](#getting-started)
- [Components](#components)
- [Security model](#security-model)
- [Run records](#run-records)
- [Project status](#project-status)
- [Documentation](#documentation)
- [License](#license)

---

## The problem

Services rate-limit and bill by API key or wallet. AI agents make keys free: one person with 50 agent keys gets 50 shares of every free tier, 50 seats in every queue and 50 chances to abuse a service, with nothing tying the keys back to them. Blocking agents outright throws away the legitimate ones.

Pentos keeps agents welcome and makes them accountable. A service sees *which verified human* stands behind each request and enforces its limits on that human, across every key they control.

## How Pentos works

```mermaid
sequenceDiagram
    autonumber
    actor H as Human (ME ID)
    participant A as Attestor
    participant C as Pentos contract (ME Hub)
    participant Ag as AI agent
    participant G as Service + Pentos gateway

    H->>A: Request attestation for my address
    A->>A: Look up ME ID in the ME Hub DID module
    A-->>H: Signed attestation (DID hash, expiry)
    H->>C: BindPrincipal (address ↔ ME ID)
    H->>C: RegisterAgents (up to 50 keys, scopes, caps)
    Ag->>G: Signed request (secp256k1, nonce, timestamp)
    G->>C: Who owns this key? Valid? Reputation?
    G->>G: Atomic per-human quota check (Redis Lua)
    G-->>Ag: 200, or 429 human_quota_exhausted
    H->>C: RevokeAll (kill switch)
    C-->>G: wasm-revoke_all event (websocket)
    G-->>Ag: 401 for every agent, about 1 s after the broadcast
```

1. **Bind.** The human proves they hold an ME ID. The attestor checks the ME Hub DID module and signs a short-lived attestation; the contract binds the human's address to a hash of that DID.
2. **Register.** The human registers agent keys on-chain, each with scopes, an expiry and an optional daily spending cap. Every key signs its own registration, so nobody can register a key they do not hold.
3. **Gate.** Services put the Pentos gateway in front of their API. It verifies each request's signature, resolves the key to its human and charges a quota shared by all of that human's agents.
4. **Revoke.** One transaction (`RevokeAll`) invalidates every agent of a human. Gateways watch the chain and refuse those agents as soon as the event lands.

## Features

| Feature | What it gives services and humans |
|---|---|
| **Per-human quotas** | Limits apply to the human behind the keys, enforced atomically in Redis across all gateway instances |
| **Kill switch** | `RevokeAll` stops every agent of a human; measured at 0.77 to 1.42 s from broadcast to all 50 agents refused |
| **Shared spending cap** | Agents pay from the human's on-chain vault through a gasless relayer, under one daily cap for all of them |
| **Scopes** | Each agent is limited to the routes its human allowed (`tickets:buy`, `attendees:read`, `pay`, ...) |
| **Reputation** | Verified services can report abuse; reports follow the ME ID, not the address, so a fresh wallet does not reset it |
| **Usage receipts** | Gateways post a Merkle root of per-human usage each epoch; anyone can verify their own usage in the browser |
| **MCP server** | Any MCP client (Claude Code, Claude Desktop, ...) becomes a Pentos agent without seeing the key |
| **Framework adapters** | Drop-in middleware for Express, Fastify and Next.js |

## Architecture

```mermaid
flowchart LR
    subgraph Human
        W[Wallet<br/>ME Pass / Keplr]
        Con[Console<br/>/console]
    end
    subgraph Agents
        SDK["@pentos/agent SDK"]
        MCP["@pentos/mcp server"]
    end
    subgraph Service
        GW["@pentos/gateway"]
        R[(Redis)]
        App[Service API]
    end
    Att[Attestor]
    Rel[Relayer]
    K[(Pentos contract<br/>ME Hub)]
    DID[(ME ID / DID module)]

    Con --> W --> K
    Con --> Att --> DID
    SDK --> GW
    MCP --> SDK
    GW --> R
    GW --> App
    GW <-- queries + websocket --> K
    SDK -- PaySigned --> Rel --> K
```

| Component | Path | Role |
|---|---|---|
| Contract | [`contracts/pentos`](contracts/pentos) | CosmWasm (Rust): principals, agents, vault and caps, services, receipts, reports, reputation |
| Shared library | [`packages/shared`](packages/shared) | Canonical signing payloads, chain config, contract types, fee and RPC helpers, golden vectors shared with Rust |
| Gateway | [`packages/gateway`](packages/gateway) | Request pipeline, atomic quota, registry cache, kill-switch watcher, receipts, reports, adapters |
| Agent SDK | [`packages/agent`](packages/agent) | Keys, signed `fetch`, discovery, quota probe, `pay()` through the relayer |
| MCP server | [`packages/mcp`](packages/mcp) | Pentos agent over MCP (stdio and Streamable HTTP) |
| Attestor | [`services/attestor`](services/attestor) | Checks ME ID on ME Hub and signs bind attestations (Fastify) |
| Relayer | [`services/relayer`](services/relayer) | Broadcasts agents' signed payments and pays the gas (Fastify) |
| Web app | [`apps/demo`](apps/demo) | Next.js: landing page, console, the TicketDrop demo service and `/live` |

<details>
<summary>Full repository layout</summary>

| Path | Contents |
|---|---|
| `contracts/pentos/` | The Pentos contract (crate 0.4.0) |
| `contracts/hello/` | Counter contract used to smoke-test a chain |
| `packages/shared/` | `@pentos/shared` |
| `packages/agent/` | `@pentos/agent` |
| `packages/gateway/` | `@pentos/gateway` (adapters at `/express`, `/fastify`, `/next`) |
| `packages/mcp/` | `@pentos/mcp`, bundled to `dist/stdio.js` and `dist/serve-http.js` |
| `services/attestor/` | ME ID attestor, plus `scripts/probe-meid.ts` to inspect the DID module |
| `services/relayer/` | PaySigned relayer |
| `apps/demo/` | Web app; the swarm runner and demo end-to-end tests are in `scripts/` |
| `scripts/` | `keygen`, `deploy`, `register-service`, `admin`, `chain-smoke`, `devnet.sh` |
| `deployments/` | `testnet.json` (live deployment, every tx hash) and `devnet-runs.json` (recorded runs) |
| `docs/` | Build spec, design notes, runbook, devnet guide, error codes, submission checklist |
| `.github/workflows/ci.yml` | CI: lint, typecheck, TypeScript tests, web build; clippy, cargo test, wasm build, `cosmwasm-check` |

</details>

## Live deployment

Everything runs against the ME Hub testnet. Full details, including every transaction hash, are in [`docs/RUNBOOK.md`](docs/RUNBOOK.md#live-deployment-me-hub-testnet-2026-12-10) and [`deployments/testnet.json`](deployments/testnet.json).

| Piece | Where |
|---|---|
| Web app (landing, docs, console, `/live`) | https://pentos-linoxbt1.vercel.app (Vercel) |
| TicketDrop gateway (agents call this) | https://ticketdrop-production.up.railway.app (Railway, long-running, so its websocket to the chain stays open) |
| Contract | `me1z6lp7ddyvdcufvm4rw2xe2ppsgctvymjrk0n6anprxchu0ult2kstwnk5j` |
| Demo service | `ticketdrop`, registered and verified on-chain at the Railway URL |
| Attestor | https://attestor-production-5ed7e712.up.railway.app (Railway) |
| Relayer | https://relayer-production-77076a56.up.railway.app (Railway; `/v1/status` shows its balance) |
| Store | Redis on Railway |

ME Hub specifics the code handles:

- **MEC has 8 decimals** (1 MEC = 10<sup>8</sup> umec). `PENTOS_MEC_DECIMALS` defaults by chain ID.
- **Minimum fee.** The Hub refuses any fee below a flat 10,000 umec, whatever the gas. Every transaction sender applies that floor (`PENTOS_MIN_FEE`).
- **RPC fallback.** When the public RPC's load balancer refuses JSON-RPC POST requests, clients retry over GET automatically.

## Getting started

### Prerequisites

- **Node.js 20+** and **pnpm** (`corepack enable pnpm`)
- **Rust** via rustup; [`rust-toolchain.toml`](rust-toolchain.toml) pins 1.78.0 with the `wasm32-unknown-unknown` target
- **Docker**, for the CosmWasm optimizer (`cosmwasm/optimizer:0.17.0`)
- **cosmwasm-check 1.5**: `cargo +1.78.0 install cosmwasm-check --version "~1.5" --locked`

### Install, test and build

```bash
pnpm install            # installs dependencies and bundles the MCP server
pnpm test               # TypeScript tests in every package + cargo test
pnpm lint               # ESLint
pnpm typecheck          # tsc for scripts/ and every package
pnpm build:contract     # optimized wasm in artifacts/
pnpm check:contract     # wasmvm 1.4 capability check
pnpm schema             # contract JSON schemas into schema/
```

Every environment variable the apps, services and scripts read is listed, with its default, in [`.env.example`](.env.example).

### Run locally against a devnet

A local CosmWasm devnet (wasmd with ME Hub settings: prefix `me`, denom `umec`, wasmvm 1.4) runs every end-to-end test. Setup is in [`docs/DEVNET.md`](docs/DEVNET.md).

```bash
pnpm devnet             # start the devnet
pnpm devnet:deploy      # store and instantiate the contract
pnpm devnet:service     # register and verify TicketDrop
pnpm --filter @pentos/demo dev     # http://localhost:3000
pnpm e2e                # every end-to-end suite, then the full demo three times
```

### Deploy to ME Hub

The step-by-step guide is [`docs/RUNBOOK.md`](docs/RUNBOOK.md). In short:

1. `cp .env.example .env`, set `PENTOS_RPC` and `DEPLOYER_MNEMONIC`, and fund the deployer from the [faucet](https://www.mec.me/en-US/faucet).
2. `pnpm keygen` creates the attestor key (`ATTESTOR_PRIVATE_KEY`, or only `ATTESTOR_PUBKEY_HEX` locally).
3. `pnpm build:contract && pnpm chain:deploy` stores and instantiates the contract and writes `deployments/testnet.json`.
4. Host the attestor and relayer (Dockerfiles in each service) with Redis, then deploy `apps/demo`.
5. `pnpm service:register --url <app URL> --verify` registers the service and has the admin verify it, pinned to that URL, key and policy.

## Components

### Smart contract

The contract implements all of spec section 8, plus the audit and review fixes and admin tools: 23 execute messages, 13 queries, `wasm-*` events and named errors (every error is in [`docs/ERRORS.md`](docs/ERRORS.md)).

| Area | Messages |
|---|---|
| Identity | `BindPrincipal`, `RefreshBinding`, `Unbind` (admin), `AllowRebind` (admin) |
| Agents | `RegisterAgents` (1 to 50 per tx), `UpdateAgent`, `RevokeAgent`, `RevokeAll` |
| Money | `Deposit`, `Withdraw`, `SetHumanCap`, `PaySigned`, `PostBond`, `WithdrawBond` |
| Services | `RegisterService`, `UpdatePolicy`, `VerifyService` (admin, with pins), `SubmitReceipt` |
| Accountability | `Report`, `VoidReport` (admin) |
| Administration | `UpdateConfig`, `ProposeAdmin`, `AcceptAdmin` |

**Signatures** are secp256k1 over `sha256(utf8(payload))`, 64-byte compact, hex, with high-S rejected. Payloads are domain-separated and bound to the chain and contract where they are checked on-chain:

```
bind:     pentos/bind/v1|{chain_id}|{contract}|{owner}|{did_hash}|{expiry}
pay:      pentos/pay/v1|{chain_id}|{contract}|{agent_pubkey}|{to}|{amount}|{nonce}|{expiry}
register: pentos/reg/v1|{chain_id}|{contract}|{owner}|{agent_pubkey}
request:  pentos/req/v1|{service_id}|{METHOD}|{path_and_query}|{sha256(body)}|{ts}|{nonce}
did:      did_hash = sha256("pentos/did/v1|" + did)
leaf:     sha256("pentos/leaf/v1|" + did_hash + "|" + units)
```

TypeScript builders live in [`packages/shared/src`](packages/shared/src) and the Rust ones in [`contracts/pentos/src/sig.rs`](contracts/pentos/src/sig.rs). Both test suites check the same golden vectors ([`packages/shared/test/golden.json`](packages/shared/test/golden.json)), including byte-identical RFC 6979 signatures.

Where the contract deliberately differs from the spec (reputation following the DID, report-griefing protection, two-step admin transfer and more) is documented in [`docs/DESIGN.md`](docs/DESIGN.md#contract-differences-from-the-spec).

### Gateway

```ts
import { createPentosGuard } from '@pentos/gateway';
import { pentosExpress } from '@pentos/gateway/express';   // or /fastify, or /next (withPentos)

const guard = await createPentosGuard({             // refuses to start if the policy hash differs from the chain
  policy,
  chain: { chainId, rpc, ws },
  contract,
  redis: { url: process.env.REDIS_URL },            // or Upstash: { url, token }
});
app.use(pentosExpress(guard));                      // also serves /.well-known/pentos.json
// handlers read req.pentos = { didHash, agent, scopes, remaining, resetsAt, reputation, ... }
```

A policy declares the routes, their scopes and costs, and the per-human and per-agent windows:

```json
{
  "pentos": "1",
  "service_id": "ticketdrop",
  "routes": {
    "POST /tickets":   { "scope": "tickets:buy",    "cost": 1 },
    "GET /attendees":  { "scope": "attendees:read", "cost": 0 }
  },
  "per_human": { "window": "1d", "units": 2 },
  "per_agent": { "window": "1d", "units": 2 },
  "min_reputation": 300,
  "require_bound": true
}
```

What the gateway does on every request:

- **Verifies** the signature, timestamp and canonical path, then resolves the key on-chain (cached 20 s, LRU-bounded) before claiming the nonce, so forged requests cannot burn nonces.
- **Charges** the per-human and per-agent quotas in one atomic Redis Lua script shared by every instance, and refunds them when the handler fails with a 5xx.
- **Watches** the chain over a websocket and evicts cached agents on revocation, registration, binding and report events. It falls back to polling, and fails closed (`503 registry_unavailable`) when the chain is unreachable for 30 s.
- **Posts receipts** each epoch as a Merkle root, and serves each human's proof at `GET /pentos/v1/proof/{epoch}/{did_hash}`.
- **Reports** agents that keep calling routes outside their scope (3 times in 60 s), with canonical evidence kept for 90 days.

The full list of gateway behaviours and the reasoning behind each is in [`docs/DESIGN.md`](docs/DESIGN.md#gateway).

### Agent SDK

```ts
import { PentosAgent } from '@pentos/agent';

const agent = PentosAgent.fromKey(process.env.PENTOS_AGENT_KEY!, { rpc, contract, chainId, relayerUrl });
const res = await agent.fetch('https://svc.example/tickets', { method: 'POST', body: JSON.stringify({ qty: 1 }) });
const { remaining, resetsAt } = await agent.quota('https://svc.example');  // consumes nothing
await agent.pay({ to: 'me1...', amount: '1000000' });                     // gasless, under the human's cap
```

Before signing anything, the SDK checks on-chain that the service ID is registered at the origin being called. If not, it throws `ServiceVerificationError` and sends nothing, so a host cannot claim another service's identity and replay signed requests. Signed requests never follow redirects unless asked to.

### Relayer

Agents hold no gas. The relayer validates their signed payment intents locally, simulates them and broadcasts them in order, paying the fee.

| Endpoint | Returns |
|---|---|
| `POST /v1/pay` `{agent_pubkey, to, amount, nonce, expiry, sig}` | `200 {tx_hash, height, gas_used}`; `400` with the contract error (`HumanCapExceeded`, `BadNonce`, ...); `429` for rate and gas budgets; `502`/`504` for chain failures |
| `GET /v1/status` | Relayer address, balance, queue, limits and stats |
| `GET /healthz` | `{ok: true}` |

It limits gas per human and per agent over a rolling window, refuses dust and self-payments, and simulates from a separate key so simulation never races its own broadcasts. Details: [`docs/DESIGN.md`](docs/DESIGN.md#relayer).

### Attestor

| Endpoint | Returns |
|---|---|
| `POST /v1/attest` `{address}` | A signed bind attestation if the address holds an ME ID; `404 no_me_id` otherwise |
| `GET /v1/pubkey` | The attestor's public key (must match the contract's `attestor_pubkey`) |
| `GET /healthz` | Chain, contract and DID source |

It reads the ME Hub DID module over REST (`PENTOS_DID_SOURCE=rest`). The hosted attestor has signed for a real ME ID holder on the testnet and refused an address without one. A stub DID source exists for local devnets only and refuses to start on ME chain IDs.

### MCP server

`@pentos/mcp` turns any MCP client into a Pentos agent. The server holds the key; the model only calls tools.

| Tool | Does |
|---|---|
| `pentos_whoami` | The agent's key, owner, scopes and validity |
| `pentos_discover {base_url}` | The service's `/.well-known/pentos.json` |
| `pentos_fetch {url, method, headers?, body?}` | A signed request; Pentos refusals come back as `pentos_error` |
| `pentos_quota {base_url}` | Remaining quota, without consuming any |
| `pentos_pay {to, amount_umec, memo?}` | Pays through the relayer (needs the `pay` scope) |

There are no register, revoke or withdraw tools: those need the human's signature, so a model can never widen its own permissions. Requests only reach hosts in `PENTOS_ALLOWED_HOSTS`, and the model cannot set `X-Pentos-*` headers.

```bash
# stdio (Claude Code, Claude Desktop, ...)
claude mcp add pentos \
  -e PENTOS_AGENT_KEY=<hex> -e PENTOS_RPC=https://beta-hub-26657.explorer-testnet.me \
  -e PENTOS_CONTRACT=me1z6lp7ddyvdcufvm4rw2xe2ppsgctvymjrk0n6anprxchu0ult2kstwnk5j \
  -e PENTOS_CHAIN_ID=mechain_400-1 -e PENTOS_RELAYER_URL=https://relayer-production-77076a56.up.railway.app \
  -e PENTOS_ALLOWED_HOSTS=ticketdrop-production.up.railway.app \
  -- node /abs/path/to/Pentos/packages/mcp/dist/stdio.js

# Streamable HTTP at /mcp; off loopback it requires PENTOS_MCP_TOKEN
PENTOS_MCP_TOKEN=... node packages/mcp/dist/serve-http.js
```

The HTTP transport checks `Host` and `Origin` against DNS rebinding. `@pentos/mcp` is not on npm yet; `pnpm install` builds it.

### Web app and console

One Next.js app ([`apps/demo`](apps/demo)) serves everything at one URL:

| Path | Purpose |
|---|---|
| `/` | Landing page, with numbers from the recorded runs |
| `/console` | The human's console (below) |
| `/ticketdrop`, `/live` | The demo service and its big-screen view |
| `/tickets`, `/events`, `/attendees`, `/.well-known/pentos.json`, `/pentos/v1/*` | TicketDrop's API behind the Pentos gateway |
| `/admin/*`, `/api/live` | Demo control (Bearer `DEMO_ADMIN_TOKEN`) and the `/live` snapshot |

The console is mobile-first (360 px) for the ME Pass in-app browser, and also works with Keplr on desktop (Leap shut down on 28 May 2026 and is no longer offered). Inside the ME Pass app it runs as a mini app: it connects by itself through the ME Open Platform JSBridge and ME Pass signs each transaction; this goes live once Pentos is listed on the ME Open Platform (see [`docs/MEPASS.md`](docs/MEPASS.md)). The **Connect** button in the header (on every page) opens a wallet picker that shows which wallets this browser has and how to get the others; the choice is remembered (only the wallet name, in `localStorage`) and reconnected silently on the next visit, account switches in the wallet are followed, and the account menu shows the address, MEC balance and ME ID status:

| Screen | What it does |
|---|---|
| **Bind** | Shows the address's ME ID status; binds or refreshes through the attestor |
| **Agents** | Generates keys in the browser, shows them for download before anything is broadcast, and registers up to 50 per transaction; edit and revoke |
| **Allowance** | Vault balance, today's spend against the shared cap, deposit, withdraw, set cap |
| **Usage** | Reputation and per-service usage; verifies the gateway's Merkle proof in the browser against the on-chain root |
| **Kill** | Active agents and "Stop all agents" (`RevokeAll`) |

Every page gets a Content-Security-Policy that allows only the configured chain, attestor and service origins. All demo state lives in Redis, so serverless instances agree.

### TicketDrop demo

TicketDrop sells 20 tickets to "HARBOR Demo Night". It runs in two modes to show the difference Pentos makes:

- **Mode A (API keys):** 2 tickets per key. 50 keys held by one person sweep all 20 tickets.
- **Mode B (Pentos):** 2 tickets per human. The same person's 50 agents buy 2; the other 48 get `human_quota_exhausted`, and a second human can still buy.

```bash
cd apps/demo
pnpm swarm --agents 50 --mode A      # 50 API keys sweep all 20 tickets
pnpm swarm --agents 50 --mode B      # 2 sold, 48 x human_quota_exhausted
pnpm swarm --agents 50 --pay 10000   # 50 concurrent payments against a 0.1 MEC cap: exactly 10 land
pnpm swarm --scrape                  # 3 x scope_denied -> automatic report -> reputation -100
pnpm swarm --kill                    # RevokeAll while all 50 agents probe; times the refusals
pnpm e2e                             # the whole script three times, with assertions and screenshots
```

The swarm reads its agents from `apps/demo/agents.json`, which you create in the console (Agents → "TicketDrop demo preset"). The end-to-end script asserts every number, checks that all runs agree, and writes `deployments/<chain>-runs.json`. On ME Hub it needs two humans with real ME IDs (`HUMAN_MNEMONIC`, `HUMAN2_MNEMONIC`).

## Security model

- **Key possession.** Every agent key signs its own registration; nobody can register or squat a key they do not hold.
- **Replay protection.** Requests carry a timestamp and a single-use nonce, and are bound to the service ID, method, canonical path and body hash.
- **Service binding.** Agents only sign for a service at the origin registered on-chain.
- **Least privilege for models.** The MCP server never exposes the key or any action that needs the human's signature.
- **Fail closed.** Revoked agents are never served from cache; when the chain is unreachable the gateway refuses rather than guessing.
- **Abuse resistance.** Only admin-verified services affect reputation, with at most one strike per service, human and day; the admin can void a report or reverse an unbind.
- **Front-running protection.** Service verification pins the gateway key, URL and policy hash, so an operator cannot swap them between the admin's check and the verify.
- **Funds.** Every message except `Deposit` and `PostBond` refuses attached funds; payment intents expire within a day; caps are enforced on-chain.

The reasoning behind each of these protections is in [`docs/DESIGN.md`](docs/DESIGN.md).

## Run records

Recorded on a local devnet (`pentos-devnet-1`, 2026-12-09 21:19 UTC) with 30 s receipt epochs. Contract `me1hnvfl0z2madv8k505msf9f4lztjtv9sh4pf5z4tjxpuded337unqjvdgep` (crate 0.3.0, code ID 6). The data comes from [`deployments/devnet-runs.json`](deployments/devnet-runs.json), written by `pnpm --filter @pentos/demo e2e`; the landing page reads the same file.

**Outcome (identical in all three runs):**

| Scene | Result |
|---|---|
| Mode A (50 API keys × 2 tries) | 20 sold: 20 ok, 80 `sold_out` |
| Mode B (one human's 50 agents) | 2 ok, 48 `human_quota_exhausted`; a second human: ok, ok, `human_quota_exhausted` |
| MCP agent of the same human | 429 `human_quota_exhausted` |
| 50 concurrent payments of 0.01 MEC, cap 0.1 MEC | 10 ok, 40 `HumanCapExceeded` |
| Scrape (3 × out of scope) | Report counted, reputation 500 → 400 |
| Receipt for Mode B's epoch | 2 humans, 4 units; the human's proof verifies against the on-chain root |
| Kill switch | 50 of 50 agents refused at the gateway |

**Timing (ms):**

| Measurement | Run 1 | Run 2 | Run 3 |
|---|---|---|---|
| Mode A, 100 requests | 361 | 292 | 286 |
| Mode B, 53 requests | 553 | 666 | 605 |
| 50 concurrent payments, until all settle | 1536 | 1435 | 1867 |
| RevokeAll broadcast → first refusal | 509 | 1068 | 550 |
| RevokeAll broadcast → all 50 refused | 770 | 1422 | 811 |

Kill-switch times run from the broadcast, so they include waiting for the block (about 1 s on the devnet).

<details>
<summary>Transaction hashes</summary>

| Tx | Run 1 | Run 2 | Run 3 |
|---|---|---|---|
| BindPrincipal | `1D8FAFB4E279F194F809F78D88F041D375DDE3E3BA1D87F5D87E14F149BC1C48` | `61C6A4753ED689536700F44DE378E7CCBCD8EF4407FC2A1E61112023B3C822F0` | `64C677D1443A9A3ACFB57DFFF31952709F92C5CA603753D7D8D90A462FCBCBA4` |
| RegisterAgents ×50 | `8347FD4C76D856993FCA9258E11C54329C827260BFAA4F047EB7319021309B83` | `6DE1274EC0571D3A74272639E0AB6B1FD79F2358106040B0C646CD768DAAA525` | `8827EB368AF18EFDDFE4A83C0A8181F9418950166A638E60DD8A9AA79A44AD6A` |
| RegisterService | `776009EC3647DF53256B07FFAA5E237501DD3FDC16B265BE0193215F51060B57` | `99657524FA6CA69A3965894FCBFC18B62928BAFD68B39ADB8E614A53227A904F` | `E19B4274E819B7207E05CE9CB9E135E3CFECE74BD7703CC211419B4B173E16A7` |
| VerifyService | `98C0C403AE9FCCA38DC2C3D7583A84A3B2A823DB50CD7FACE4296E996EF03FCF` | `F7C06425E758C2301E9DEE0F50F097E2993FA4E37CDA4537135BF9DFD03D94D0` | `8B858FA931E2CDFE56BAA8DAD6EBF878CE92EC84E10D713DCC2E8B635A3170F1` |
| PaySigned (one of the 10) | `E92D47573A8CFB7C5A72BF2D21A4D910FDDA171083358C4B7AECA487B1C482BB` | `B4F0B10A76274157162468933749BCEC9954C944AAD82D4FCC941106DF695DAF` | `37E17259D487653566594012D69E52C27C180BD78CB00E3E3904105748F85900` |
| Report (automatic) | `5E4D8F0155DAF7A2DD3B5567885267CEF1EA0B039B6787FDFB85CEA747E53ADE` | `0732CD25CE28ED131285569DD430373ACCBE7231692C00F51333C162B2CBC9B5` | `52B6F2FDDB4E4CC48ED34022509AF71A4ECCF4D49F4746C72087317EF50F1C7F` |
| SubmitReceipt | `D291CA83F05A014B852384CB880292152484F35A163BB3F4499CD05531F68814` | `C1B2AF82F51938461AF85EE0DBD70359062D01766CB2344BD1FE17C00F35EBA5` | `BF8D96DE42E0C49D5B52DDE9B8B3882412BBC1D5B36E63221AC50C63657FA5B0` |
| RevokeAll | `2F281DFA7D8FFA8F88C7048B776983FF114EAEA09E8A7B95987826B0E716E68E` | `18A145A6849DE57D83ED73FA7BA897A6216238553806598C033F1807B44F8309` | `AB5E187801E70D572D2BEC52263219ACB71AF85E45EAD58419613AC0CA559D4E` |

</details>

## Project status

| Area | State |
|---|---|
| Contract (crate 0.4.0) | Complete, with audit fixes and admin tools; deployed on ME Hub testnet (code ID 100) |
| Attestor | Hosted on Railway; tested against the real ME Hub DID module |
| Relayer | Hosted on Railway and funded |
| Gateway, SDK, MCP server | Complete, with adapters and tests against a real Redis |
| Web app and console | Live on Vercel; TicketDrop registered and verified on-chain |
| Demo runs | The 50-agent runs are recorded on the local devnet. On the testnet, `e2e:testnet` drives the live site with a real testnet ME ID: bind, register, cap, deposit, per-human ticket quota, relayer payment, kill switch (every agent refused about 1 s after the kill tx) |
| ME Pass mini app | Bridge built and tested with a simulated ME Pass container on the testnet; needs an ME Open Platform listing with signing enabled ([`docs/MEPASS.md`](docs/MEPASS.md)) |
| Distribution | `@pentos/*` packages are not yet published to npm |

## Documentation

| Document | Contents |
|---|---|
| [`docs/Pentos_Build_Spec.pdf`](docs/Pentos_Build_Spec.pdf) | The full build specification |
| [`docs/MEPASS.md`](docs/MEPASS.md) | Running Pentos as an ME Pass mini app, and how to list it |
| [`docs/DESIGN.md`](docs/DESIGN.md) | Design decisions and differences from the spec |
| [`docs/RUNBOOK.md`](docs/RUNBOOK.md) | Deploying and operating on ME Hub; the live deployment; admin tools |
| [`docs/DEVNET.md`](docs/DEVNET.md) | Running a local devnet |
| [`docs/ERRORS.md`](docs/ERRORS.md) | Every error code, from the contract, gateway and relayer |
| [`docs/PHASES.md`](docs/PHASES.md) | The build plan |
| [`docs/SUBMISSION.md`](docs/SUBMISSION.md) | Hackathon submission checklist |

## License

[MIT](LICENSE)
