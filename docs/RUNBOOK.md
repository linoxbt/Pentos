# Testnet runbook (zero to live)

Spec section 20, adapted to the scripts in this repository. Every step has been rehearsed on the local CosmWasm
devnet (wasmd with ME Hub settings, [DEVNET.md](DEVNET.md)); on ME Hub only the endpoints, keys and the DID source
change.

## Live deployment (ME Hub testnet, 2026-12-10)

| | |
|---|---|
| Contract | `me1z6lp7ddyvdcufvm4rw2xe2ppsgctvymjrk0n6anprxchu0ult2kstwnk5j` (0.4.0, code 100, admin = deployer `me1j26p4zf7x98cmrvwph6lgxm9npqryfpnsa3m8s`) |
| Service | `ticketdrop`, registered and verified (pinned), operator `me16hcyq452vau6x62auxa53e3peqg83wjrvpkuwu` |
| Attestor | `https://attestor-production-5ed7e712.up.railway.app` (Railway project **pentos**) |
| Relayer | `https://relayer-production-77076a56.up.railway.app` (`/v1/status` shows its balance), `me1g0zwytrxqkkjx4p7c0zfkqu4r734kxp6sce6cl` |
| Redis | Railway project **pentos**, reached by the web app through the TCP proxy |
| TicketDrop gateway (Railway) | `https://ticketdrop-production.up.railway.app`, service **ticketdrop** in Railway project **pentos**, built from `main` with `apps/demo/Dockerfile`. A long-running server, so the gateway keeps its websocket to the chain open and revocations reach it in about a second. `REDIS_URL`, `OPERATOR_MNEMONIC` and `DEMO_ADMIN_TOKEN` are references to the Redis service and the `KEEP_*` project variables. TicketDrop's registered URL is this one (UpdatePolicy tx `74E8FCEC…7B1C`, re-verified with pins in tx `9CAFE7A1…74DE`), so agents using the SDK call Railway and refuse the Vercel and Netlify origins |
| Web app (Netlify copy) | `https://pentos-app.netlify.app`, same settings and shared Redis; agents refuse it |
| Web app (Vercel) | `https://pentos-linoxbt1.vercel.app`, Vercel project **pentos** (team Linoxbt, `linoxbt1`), built from `main` with the same testnet settings. `OPERATOR_MNEMONIC`, `REDIS_URL` and `DEMO_ADMIN_TOKEN` are Sensitive variables there, so it shares the Netlify site's Redis, operator key and ticket state. It is the main site for people (landing page, docs, console, `/live`); TicketDrop was registered here from tx `0F97F3EE…3086` until it moved to Railway on 2026-12-11 |

Every tx hash is in [`deployments/testnet.json`](../deployments/testnet.json). The deployer (contract admin) and
operator mnemonics, the demo admin token and the Redis password are kept as Railway project variables
(`KEEP_*`) that no service reads; the relayer key and the attestor key are on their services.

### Two ME Hub behaviours the code handles

- **Fee floor.** The Hub refuses any fee under a flat 10000 umec, whatever the gas
  (`fee must greater than or equal 10000umec`). Every signer goes through `withMinFee` (`@pentos/shared` fee.ts);
  `PENTOS_MIN_FEE` overrides the floor. The console tells Keplr-style wallets to keep the app's fee.
- **POST outages.** The public RPC's load balancer has answered every JSON-RPC POST with 503 while GET worked.
  Every client is built with `cometClient(rpc)` (`@pentos/shared` rpc.ts), which retries such a request as a
  CometBFT URI (GET) request. A wasm upload is too big for a URL; if one fails after the store went through,
  `pnpm chain:deploy -- --wasm <file> --code-id <N> --store-tx <hash>` instantiates the code already on chain.

### Test it yourself

```bash
# 1. Does an address have an ME ID? (read-only)
pnpm --filter @pentos/attestor probe:meid me1... --rest https://beta-hub-1317.explorer-testnet.me
# 2. Will the hosted attestor sign for it? (the signature is only usable by that address's wallet)
curl -X POST https://attestor-production-5ed7e712.up.railway.app/v1/attest \
  -H 'content-type: application/json' -d '{"address":"me1..."}'
# 3. Full flow: open https://pentos-linoxbt1.vercel.app/console with ME Pass or Keplr on an ME ID address,
#    bind, register agents, set a cap, deposit, then revoke.
```

An address without an ME ID gets `404 no_me_id`; a holder gets an attestation the contract accepts.

**Automated check of the live deployment** (only the wallet is simulated; the site, chain, attestor,
relayer and gateway are the real ones). The wallet needs a testnet ME ID and a little test MEC:

```bash
TEST_HUMAN_MNEMONIC="..." PENTOS_ENV_FILE=.env.testnet pnpm --filter @pentos/demo e2e:testnet
# WALLET=mepass   simulate the ME Pass app (mini app JSBridge) instead of a Keplr extension
# SITE_URL=...    test another build of the site; E2E_DEPOSIT=0.05 deposits less than the default 0.2 MEC
```

It binds (if needed), registers 3 agents, sets a daily limit and deposits, has the agents buy tickets on the
live gateway (at most 2 per human per day), pays 0.01 MEC through the relayer, then presses the kill switch
and times how long until every agent is refused. Screenshots go to `apps/demo/.smoke-testnet`.

## 0. ME Hub testnet facts (checked live on 2026-12-10)

| | |
|---|---|
| Chain ID | `mechain_400-1` (app `med`, CometBFT 0.37.5) |
| RPC | `https://beta-hub-26657.explorer-testnet.me` |
| Websocket | `wss://beta-hub-26657.explorer-testnet.me/websocket` |
| REST (LCD) | `https://beta-hub-1317.explorer-testnet.me` |
| Explorer | `https://www.explorer-testnet.me`, a transaction is `/en-US/transactions/<HASH>` |
| Faucet | `https://www.mec.me/en-US/faucet` (captcha, a small daily amount per address) |
| Denom | `umec`, **8 decimals** (1 MEC = 10^8 umec, from `/cosmos/bank/v1beta1/denoms_metadata`) |
| Gas price | `0.02umec` (the node's `minimum_gas_price`) |
| Wasm upload | open to everybody |
| Address prefix | `me` |

`PENTOS_MEC_DECIMALS` defaults to 8 on `mechain_*` chain IDs and 6 elsewhere.

### The ME ID (DID) module

The attestor reads `GET {REST}/metaearth/did/did?address=me1...`. A holder answers 200 with
`{"info":{"did","address","pubkey","status":"DID_STATUS_ACTIVE","regionId","kycLevel":"KYC_LEVEL_ONE","sub_account"}}`;
an address without an ME ID answers HTTP 500 `{"code":2,"message":"codespace did code 111: DID not found"}`, which
the attestor treats as "no ME ID", not as an outage. The sub-account route is
`/metaearth/kyc/QuerySubAccountDidResponse?sub_account=`. ME ID holders get one through ME Pass KYC (the chain
records it as `/metaearth.kyc.MsgApprove`).

Check any address yourself (read-only, signs nothing):

```bash
pnpm --filter @pentos/attestor probe:meid me1... --rest https://beta-hub-1317.explorer-testnet.me
# or straight from the chain:
curl "https://beta-hub-1317.explorer-testnet.me/metaearth/did/did?address=me1..."
```

Checked: `me1h2kll3avveklq9fra6kd9v72vmm59835502j6r` (a real holder) gets a signed attestation from the hosted
attestor, `me19tzu5usn9jvywzzjnfe39qyh5x379tdae8me4u` (no ME ID) gets 404 `no_me_id`.

## 1. Accounts and wallets

- Each team member: ME Pass with an advanced ME ID. Install Keplr for desktop testing.
- Create four testnet keys: **deployer** (also contract admin for now), **relayer**, **operator**
  (TicketDrop's service key) and the **demo human** (your ME Pass address). A teammate's ME Pass address
  is the second human in Mode B.
- Claim faucet MEC daily on each address. The relayer needs 5 MEC or more (it pays gas for every
  `PaySigned`, including the 40 that revert in the pay scene).

## 2. Toolchain

```bash
rustup toolchain install 1.78.0 && rustup target add wasm32-unknown-unknown --toolchain 1.78.0
cargo +1.78.0 install cosmwasm-check --version "~1.5" --locked
corepack enable pnpm && pnpm install
```

Docker is needed for the optimizer image (`cosmwasm/optimizer:0.17.0`).

## 3. Day-1 smoke test

```bash
cp .env.example .env          # set PENTOS_RPC, PENTOS_WS, PENTOS_REST, PENTOS_EXPLORER_TX_URL, DEPLOYER_MNEMONIC
pnpm build:contract           # artifacts/hello.wasm, artifacts/pentos.wasm
pnpm check:contract
pnpm chain:hello              # upload, instantiate, increment once, check the count
```

If the Hub rejects the optimizer output, use the raw 1.78 build: `pnpm build:wasm`, then
`pnpm chain:hello --wasm target/wasm32-unknown-unknown/release/hello.wasm`.

## 4. Build and deploy Pentos

```bash
cargo test -p pentos
pnpm keygen                   # prints a key: put private_key_hex in .env as ATTESTOR_PRIVATE_KEY
                              # (or only pubkey_hex as ATTESTOR_PUBKEY_HEX)
pnpm chain:deploy             # writes PENTOS_CONTRACT, PENTOS_CODE_ID, PENTOS_EPOCH_SECS to .env and deployments/testnet.json
```

The instantiate config is `epoch_secs` from `PENTOS_EPOCH_SECS` (default 600; it is fixed for the contract's life,
so choose it before deploying), `bind_ttl_max_secs 604800`, `max_agents_per_principal 100`. The admin is
`ADMIN_ADDRESS`, or the deployer when that is empty; a later admin change is `ProposeAdmin` + `AcceptAdmin`.

## 5. Services (Railway)

Every variable below is in `.env.example` with its default.

Both services have a Dockerfile (`services/attestor/Dockerfile`, `services/relayer/Dockerfile`, build context = the
repository root) and a `/healthz` health check. The hosted project is **pentos** on Railway: Redis plus the two
services, with the chain settings as shared variables (`PENTOS_CHAIN_ID`, `PENTOS_RPC`, `PENTOS_REST`,
`PENTOS_MEC_DECIMALS=8`, `PENTOS_GAS_PRICE`, `NODE_ENV=production`, `TRUST_PROXY=1`). The web app on Netlify reaches
Redis through Railway's TCP proxy (`REDIS_URL`).

| Service | Start | Variables |
|---|---|---|
| attestor | `pnpm --filter @pentos/attestor start` | `ATTESTOR_PRIVATE_KEY`, `PENTOS_CHAIN_ID`, `PENTOS_CONTRACT`, `PENTOS_REST`, `PENTOS_PREFIX`, `PENTOS_DID_SOURCE=rest` (the stub refuses `mechain_*` chain IDs), `ATTESTOR_ALLOWED_DID_STATUSES`, `ATTESTOR_MIN_KYC_LEVEL`, `ATTESTOR_SUBACCOUNT_LOOKUP`, `ATTESTOR_TTL_SECS`, `ATTESTOR_CORS_ORIGINS` (required with `NODE_ENV=production`), `ATTESTOR_RATE_IP`, `ATTESTOR_RATE_ADDRESS`, `ATTESTOR_TRUST_PROXY` (proxy hop count), `HOST`, `PORT` (8787), `LOG_LEVEL` |
| relayer | `pnpm --filter @pentos/relayer start` | `RELAYER_MNEMONIC`, `PENTOS_RPC`, `PENTOS_CHAIN_ID`, `PENTOS_CONTRACT`, `PENTOS_PREFIX`, `PENTOS_DENOM`, `PENTOS_MEC_DECIMALS`, `PENTOS_GAS_PRICE`, `RELAYER_GAS_MULTIPLIER`, `RELAYER_CORS_ORIGINS` (required with `NODE_ENV=production`), `RELAYER_TRUST_PROXY`, `RELAYER_RATE_IP`, `RELAYER_MAX_QUEUED_PER_AGENT`, `RELAYER_TX_TIMEOUT_MS`, `RELAYER_RPC_TIMEOUT_MS`, `RELAYER_MIN_AMOUNT`, `RELAYER_ALLOW_SELF_PAY`, `RELAYER_BUDGET_WINDOW_SECS`, `RELAYER_PRINCIPAL_MAX_TXS`, `RELAYER_PRINCIPAL_MAX_GAS`, `RELAYER_AGENT_MAX_TXS`, `RELAYER_AGENT_MAX_GAS`, `RELAYER_BALANCE_CHECK_MS`, `HOST`, `PORT` (8788) |
| mcp (optional) | `node packages/mcp/dist/serve-http.js` (or `pnpm --filter @pentos/mcp start:http`) | `PENTOS_AGENT_KEY`, `PENTOS_RPC`, `PENTOS_CONTRACT`, `PENTOS_CHAIN_ID`, `PENTOS_RELAYER_URL`, `PENTOS_ALLOWED_HOSTS`, `PENTOS_MCP_TOKEN`, `PENTOS_MCP_PUBLIC_HOSTS` (the public host name behind the proxy), `PENTOS_VERIFY_SERVICE`, `HOST`, `PORT` (8790) |

Fund the relayer (5 MEC+). `GET /v1/status` on the relayer shows its address, balance, queue, limits and counters.
The relayer creates its simulator account (HD index 1) with 1 umec at boot, and logs an error below 1 MEC and a
warning below 5 MEC. Its default gas budgets (per human: 200 txs and 60M gas per hour; per agent: 60 txs and 18M gas)
leave room for the 50-agent demo and a few retakes.

## 6. Register the demo service

```bash
pnpm service:register --policy apps/demo/policy.json --url https://<demo-host>
```

This hashes `policy.json`, sends `RegisterService` from the operator (or `UpdatePolicy` when the hash or
URL changed), and prints the service id and policy hash. The URL must be `https://` (the contract accepts `http://`
only for `localhost` / `127.0.0.1`), and agents refuse to sign for a service whose registered URL has a different
origin from the one they call. The admin then marks it verified so reports count toward reputation: add `--verify`
when the admin key is in `.env` as `ADMIN_MNEMONIC` or `DEPLOYER_MNEMONIC`. The verify is pinned to the gateway key,
URL and policy hash just registered, so it fails with `ServiceChanged` if the operator changed any of them in between.

## 7. The web app (Netlify)

`apps/demo` is the one app people open: landing page `/`, console `/console`, TicketDrop `/ticketdrop`
and `/live`, plus TicketDrop's gateway routes. One site, one URL. It is deployed today at
https://pentos-app.netlify.app with none of the variables below set (no chain, attestor, relayer or Redis):
`/.well-known/pentos.json` answers 200 with the policy, `/pentos/v1/*` answers `503 not_configured`, the TicketDrop
routes answer `503 demo_not_configured`, and `/live` can replay a recorded devnet run.

Server variables (Netlify site settings → Environment variables): `PENTOS_CHAIN_ID`, `PENTOS_RPC`,
`PENTOS_WS`, `PENTOS_REST`, `PENTOS_CONTRACT`, `PENTOS_GAS_PRICE`, `PENTOS_PREFIX`, `PENTOS_EXPLORER_TX_URL`,
`OPERATOR_MNEMONIC` (signs receipts and reports), `UPSTASH_REDIS_REST_URL` + `UPSTASH_REDIS_REST_TOKEN` (or
`REDIS_URL`), `DEMO_ADMIN_TOKEN`, `PENTOS_EPOCH_SECS` (must equal the contract's `epoch_secs`, else the gateway
refuses to boot), and optionally `DEMO_DOCS_URL`, `DEMO_AUTO_RECEIPTS`, `PENTOS_LOG_LEVEL`. A shared store is
required: without Upstash or `REDIS_URL`, Netlify answers `503 demo_not_configured` on the demo routes, and
`DEMO_ALLOW_MEMORY_STORE=1` must never be set there (each function instance would have its own memory). Leave
`DEMO_MODE` unset (Mode B) once the chain is configured.

Console variables are baked in at build time: the `NEXT_PUBLIC_PENTOS_*` values in
`apps/demo/.env.console.example`, with `NEXT_PUBLIC_PENTOS_DEV_SIGNER=0`. Leave
`NEXT_PUBLIC_PENTOS_SERVICES` empty to use this same origin. The Content-Security-Policy's `connect-src` is built
from those values too; add any other origin the browser must reach to `PENTOS_CSP_CONNECT_EXTRA`.

Deploy from the repo root with the Netlify CLI (the Next.js runtime builds the server function):

```bash
netlify link --id <site-id>            # run inside apps/demo once
netlify build --offline --filter @pentos/demo
netlify deploy --no-build --prod --filter @pentos/demo --dir "$PWD/apps/demo/.netlify/static"
```

The gateway refuses to serve if the on-chain policy hash differs from `policy.json`: the Pentos routes answer
`503 gateway_unavailable` while the boot check fails, and `503 registry_unavailable` if the hash changes on-chain
later. Re-run step 6 after any policy change.

## 8. Smoke test end to end

1. On the phone (ME Pass browser), open the console: **Bind**, then **Agents** → "TicketDrop demo preset" (50
   agents). The keys are shown before anything is sent: download `agents.json`, tick "I saved the keys", then
   register. Save the file as `apps/demo/agents.json`. (Or let the swarm register them with `--register` and
   `HUMAN_MNEMONIC`, which keeps the human's mnemonic in a plaintext env file.)
2. **Allowance**: deposit 1 MEC. (The pay scene sets the cap itself.)
3. Open `https://<demo-host>/live` on the big screen. Then, from `apps/demo`, with `DEMO_URL` and
   `DEMO_ADMIN_TOKEN` set:

```bash
pnpm swarm --agents 50 --mode A        # 20 tickets swept by 50 API keys
pnpm swarm --agents 50 --mode B        # 2 sold, 48 x human_quota_exhausted; the teammate still buys 2
pnpm swarm --agents 50 --pay 10000     # 10 of 50 pays land against a 0.1 MEC cap (needs HUMAN_MNEMONIC)
pnpm swarm --scrape                    # 3 x scope_denied -> Report -> reputation drops 100
pnpm swarm --kill                      # without HUMAN_MNEMONIC: press "Stop all agents" on the phone; /live times it
```

4. Check the receipt for the epoch on the explorer, and **Usage** → "check mine" on the phone.

Each `swarm` mode resets tickets and quota keys first, so same-day reruns give the same numbers.

## 9. Run records

`pnpm --filter @pentos/demo e2e` runs the whole script three times against the env file `PENTOS_ENV_FILE`
points at (default `.env.devnet`), asserts every number, and writes `deployments/<chain>-runs.json` (for
`mechain_400-1`: `deployments/mechain-400-1-runs.json`) with one tx hash per message type. Copy the code ID,
contract address and tx hashes for bind, register, pay, revoke_all, receipt and report into the README's
**Run records** table.

The e2e starts its own relayer from `RELAYER_MNEMONIC`. On ME Hub it needs two humans that already have real
ME IDs: `HUMAN_MNEMONIC` and `HUMAN2_MNEMONIC` (it stops without them on `mechain_*` chain IDs). It binds them through
the attestor (`PENTOS_ATTESTOR_URL`) only if they are not bound. A counted report costs a reused human 100
reputation for good, so only run 1 files the report, and before run 1 the script checks that the human's
reputation covers all runs (`min_reputation` + 100 + 20 per kill switch). On the devnet it signs local attestations
with `ATTESTOR_PRIVATE_KEY`.

## 10. Admin tools

The contract admin (the deployer, unless you moved it with `ProposeAdmin` / `AcceptAdmin`) fixes mistakes with
`pnpm admin`. It signs with `ADMIN_MNEMONIC`, else `DEPLOYER_MNEMONIC`, from the env file `PENTOS_ENV_FILE` points at,
and prints the tx hash and the `wasm-*` events.

```bash
export PENTOS_ENV_FILE=.env.testnet
pnpm admin report 12                       # read report 12 (DID, counted, voided)
pnpm admin void-report 12                  # undo it; a counted report gives its strike back
pnpm admin verify-service ticketdrop-demo  # verify the service as it is right now (pinned)
pnpm admin verify-service ticketdrop-demo --unverify
pnpm admin unbind <did_hash>               # free a DID after a squat (attestor key leak)
pnpm admin allow-rebind <did_hash> <me1...>  # undo an Unbind for that address
```

- **A wrongful report.** Read it with `report`, then `void-report`. The human's `reports_against` goes down by one
  if that report counted (`uncounted=true` in `wasm-report_void`); voiding an uncounted report changes nothing.
- **A front-run verification.** `verify-service` reads the service, prints it, and sends `VerifyService` pinned to
  what it printed. If the operator changes the gateway key, URL or policy hash before the tx lands, it fails with
  `ServiceChanged` and nothing is verified. Look at the service again before retrying.
- **An Unbind by mistake.** `allow-rebind <did_hash> <address>` lifts the ban; the address then binds again with a
  fresh attestation from the attestor. It does not give the DID back by itself.
