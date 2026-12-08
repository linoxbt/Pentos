# Testnet runbook (zero to live)

Spec section 20, adapted to the scripts in this repository. Every step has been rehearsed on the local
devnet ([DEVNET.md](DEVNET.md)); on ME Hub only the endpoints, keys and the DID source change.

## 0. Before you start

Confirm in the ME Discord (spec 26): the public RPC and websocket endpoints, the explorer tx URL, MEC
decimals (6 assumed), and whether the DID module has a REST query the attestor can call.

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
cp .env.example .env          # set PENTOS_RPC, PENTOS_WS, PENTOS_EXPLORER_TX_URL, DEPLOYER_MNEMONIC
pnpm build:contract           # artifacts/hello.wasm, artifacts/pentos.wasm
pnpm check:contract
pnpm chain:hello              # upload, instantiate, increment once, check the count
```

If the Hub rejects the optimizer output, use the raw 1.78 build: `pnpm build:wasm`, then
`pnpm chain:hello --wasm target/wasm32-unknown-unknown/release/hello.wasm`.

## 4. Build and deploy Pentos

```bash
cargo test -p pentos
pnpm keygen                   # ATTESTOR_PRIVATE_KEY + ATTESTOR_PUBKEY_HEX -> .env
pnpm chain:deploy             # writes PENTOS_CONTRACT, PENTOS_CODE_ID to .env and deployments/testnet.json
```

The instantiate config is `epoch_secs 600`, `bind_ttl_max_secs 604800`, `max_agents_per_principal 100`.

## 5. Services (Railway)

| Service | Start | Variables |
|---|---|---|
| attestor | `pnpm --filter @pentos/attestor start` | `ATTESTOR_PRIVATE_KEY`, `PENTOS_CHAIN_ID`, `PENTOS_CONTRACT`, `PENTOS_REST`, `PENTOS_DID_SOURCE` (never `stub` on ME Hub), `ATTESTOR_TTL_SECS`, `ATTESTOR_CORS_ORIGINS`, `ATTESTOR_RATE_IP`, `ATTESTOR_RATE_ADDRESS` |
| relayer | `pnpm --filter @pentos/relayer start` | `RELAYER_MNEMONIC`, `PENTOS_RPC`, `PENTOS_CHAIN_ID`, `PENTOS_CONTRACT`, `PENTOS_GAS_PRICE`, `RELAYER_CORS_ORIGINS`, `RELAYER_RATE_IP`, `RELAYER_MAX_QUEUED_PER_AGENT`, `RELAYER_TX_TIMEOUT_MS` |
| mcp (optional) | `pnpm --filter @pentos/mcp start:http` | `PENTOS_AGENT_KEY`, `PENTOS_RPC`, `PENTOS_CONTRACT`, `PENTOS_CHAIN_ID`, `PENTOS_RELAYER_URL`, `PENTOS_ALLOWED_HOSTS`, `PENTOS_MCP_TOKEN` |

Fund the relayer (5 MEC+). `GET /v1/status` on the relayer shows its address and balance. The relayer
creates its simulator account (HD index 1) with 1 umec at boot.

## 6. Register the demo service

```bash
pnpm service:register --policy apps/demo/policy.json --url https://<demo-host>
```

This hashes `policy.json`, sends `RegisterService` from the operator (or `UpdatePolicy` when the hash or
URL changed), and prints the service id and policy hash. The admin then marks it verified so reports
count toward reputation: add `--verify` when the admin key is in `.env` (`DEPLOYER_MNEMONIC` / admin).

## 7. The web app (Netlify)

`apps/demo` is the one app people open: landing page `/`, console `/console`, TicketDrop `/ticketdrop`
and `/live`, plus TicketDrop's gateway routes. One site, one URL.

Server variables (Netlify site settings → Environment variables): `PENTOS_CHAIN_ID`, `PENTOS_RPC`,
`PENTOS_WS`, `PENTOS_CONTRACT`, `PENTOS_EXPLORER_TX_URL`, `OPERATOR_MNEMONIC` (signs receipts and
reports), `UPSTASH_REDIS_REST_URL` + `UPSTASH_REDIS_REST_TOKEN` (needed in production: the in-memory store
is per function instance), `DEMO_ADMIN_TOKEN`, `PENTOS_EPOCH_SECS=600`. Leave `DEMO_MODE` unset (Mode B)
once the chain is configured.

Console variables are baked in at build time: the `NEXT_PUBLIC_PENTOS_*` values in
`apps/demo/.env.console.example`, with `NEXT_PUBLIC_PENTOS_DEV_SIGNER=0`. Leave
`NEXT_PUBLIC_PENTOS_SERVICES` empty to use this same origin.

Deploy from the repo root with the Netlify CLI (the Next.js runtime builds the server function):

```bash
netlify link --id <site-id>            # run inside apps/demo once
netlify build --offline --filter @pentos/demo
netlify deploy --no-build --prod --filter @pentos/demo --dir "$PWD/apps/demo/.netlify/static"
```

The demo refuses to boot if the on-chain policy hash differs from `policy.json` (re-run step 6 after
any policy change).

## 8. Smoke test end to end

1. On the phone (ME Pass browser), open the console: **Bind**, then **Agents** → register 50 → download
   `agents.json` into `apps/demo/agents.json`. (Or let the swarm register them from `HUMAN_MNEMONIC`.)
2. **Allowance**: deposit 1 MEC. (The pay scene sets the cap itself.)
3. Open `https://<demo-host>/live` on the big screen. Then, from `apps/demo`, with `DEMO_URL` and
   `DEMO_ADMIN_TOKEN` set:

```bash
pnpm swarm --agents 50 --mode A        # 20 tickets swept by 50 API keys
pnpm swarm --agents 50 --mode B        # 2 sold, 48 x human_quota_exhausted; the teammate still buys 2
pnpm swarm --agents 50 --pay 10000     # 10 of 50 pays land against a 0.1 MEC cap
pnpm swarm --scrape                    # 3 x scope_denied -> Report -> reputation drops 100
pnpm swarm --kill                      # or press the Kill button on the phone; /live times it
```

4. Check the receipt for the epoch on the explorer, and **Usage** → "check mine" on the phone.

Each `swarm` mode resets tickets and quota keys first, so same-day reruns give the same numbers.

## 9. Run records

`pnpm --filter @pentos/demo e2e` runs the whole script three times against whatever `PENTOS_ENV_FILE`
points at, asserts every number, and writes `deployments/<chain>-runs.json` with one tx hash per message
type. Copy the code ID, contract address and tx hashes for bind, register, pay, revoke_all, receipt and
report into the README's **Run records** table.

On ME Hub the e2e needs a reachable attestor (`PENTOS_ATTESTOR_URL`) and humans with real ME IDs; on the
devnet it signs local attestations with `ATTESTOR_PRIVATE_KEY`.
