# Submission (spec 25)

## Project description

**Pentos: 50 agents. 1 human. 1 shared quota.**

**Target users.** Services that offer free tiers, limited drops, faucets or votes; developers running AI
agents; and anyone who needs agent traffic without sybil abuse.

**Problem.** AI agents are legitimate traffic, but per-account and per-key limits mean one person running
50 agents takes 50 shares of everything.

**Solution.** Pentos binds every agent to a verified human's ME ID. Services running the Pentos gateway
count quotas, spending and accountability per human across all of that human's agents. One on-chain kill
switch stops every agent everywhere.

**Core features.**

- ME ID principal binding (one DID, one principal), with expiring binds. A DID can move to a new address
  only after its old binding has been expired for a day, and the old principal is then detached.
- An on-chain agent registry with scopes, per-agent caps and expiry; up to 50 agents per transaction, each
  proving it holds its key by signing a registration payload.
- A shared per-human quota enforced atomically at the gateway (one Lua script per request; tested with
  200 concurrent requests from 50 agents against real Redis).
- A MEC vault with a shared per-human daily spending cap enforced in the contract: 50 concurrent pays
  against a 0.1 MEC cap land exactly 10.
- Epoch-based revocation of all agents in one transaction; the gateway hears the event over the
  websocket. On the devnet the first agent is refused 0.34 to 0.81 s after the broadcast and all 50
  within 0.64 to 1.07 s (README **Run records**).
- Per-epoch Merkle usage receipts with personal inclusion proofs, checkable in the browser.
- Abuse reports (with canonical evidence) and reputation; only admin-verified services count, at most
  one strike per service, human and day.
- An agent SDK (`@pentos/agent`), gateway middleware for Express, Fastify and Next.js
  (`@pentos/gateway`), and an MCP server (`@pentos/mcp`) so any MCP agent can act under Pentos without
  ever holding a tool that widens its own permissions.

**ME access methods.** ME ID via the DID module (read by the attestor over ME Hub REST, verified
in-contract through attestor signatures); the `pentos` CosmWasm contract, built for ME Hub
(`mechain_400-1`) but so far deployed only on a local CosmWasm devnet (wasmd with ME Hub settings); MEC
vault and payments; contract events for real-time revocation; on-chain receipts and reports. The live ME
ID lookup has not been tested against a real chain.

**Demo.** TicketDrop sells 20 tickets to "HARBOR Demo Night". Mode A limits per API key: 50 keys from
one person take all 20. Mode B runs the Pentos gateway: the same person's 50 agents get 2, the other 48
are refused with `human_quota_exhausted`, and a teammate still buys 2. Then 50 concurrent payments land
exactly 10, an agent that scrapes outside its scope is reported and loses reputation, and one tap on the
kill switch stops all 50. `/live` shows it in split screen.

## Checklist (25.1)

| Item | Status |
|---|---|
| Registered before 27 Nov 15:59 UTC, captain's ME ID, edit link saved | Team task |
| All members have advanced ME ID | Team task |
| Project description (above), in English | Done |
| Repo link, final commit hash, run instructions; reviewer access if private | Run instructions in the README; link and hash at submit time |
| Video, 3 to 5 min, English narration or subtitles (script: spec 24) | To record; against the testnet once ME publishes an endpoint, otherwise against the local devnet |
| Experience mode: console and TicketDrop URLs, plus local run steps | One URL: https://pentos-app.netlify.app (console at `/console`, TicketDrop at `/ticketdrop` and `/live`). It has no chain, attestor, relayer or Redis connected: the console shows that no chain is connected, the TicketDrop routes answer `503 demo_not_configured`, and `/live` can replay a recorded devnet run ("Replay recorded run"). Local run steps: README and [DEVNET.md](DEVNET.md) |
| Run records: code ID, contract, tx hashes for bind, register, pay, revoke_all, receipt, report | Devnet: README **Run records** (from `deployments/devnet-runs.json`). Testnet: not run yet; `PENTOS_ENV_FILE=<testnet env> pnpm --filter @pentos/demo e2e` writes `deployments/<chain>-runs.json` |
| Commit history inside the event window | Yes |
| Submitted by 20 Dec (buffer); hard deadline 21 Dec 15:59 UTC | Pending |

## What is still blocked on ME Hub

Everything has run end to end on a local CosmWasm devnet (wasmd with ME Hub settings: `wasmd` 0.43,
wasmvm 1.4, prefix `me`). Nothing has run on the ME testnet: ME has not published an RPC endpoint.
Moving to `mechain_400-1` needs: the public RPC, REST and websocket endpoints, funded deployer, relayer
and operator keys, two humans with real ME IDs for the e2e (`HUMAN_MNEMONIC`, `HUMAN2_MNEMONIC`), a check
that the attestor's DID module lookup works against the real chain (it is untested; check with
`pnpm --filter @pentos/attestor probe:meid`), and confirmation of MEC decimals. The hosted site also
needs a chain, attestor, relayer and Redis (Upstash) before its chain actions work. The steps are in
[RUNBOOK.md](RUNBOOK.md).
