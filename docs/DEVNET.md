# Local devnet

A local stand-in for ME Hub: `wasmd` v0.43.0 (wasmvm 1.4.1, the VM ME Hub runs), built with
bech32 prefix `me`, a single validator, denom `umec`, 1-second blocks and min gas price `0.02umec`.
Everything runs locally. Nothing here touches the ME testnet.

## Build the binary (once)

```bash
git clone --depth 1 --branch v0.43.0 https://github.com/CosmWasm/wasmd.git
sed -i 's/^\tBech32Prefix = "wasm"/\tBech32Prefix = "me"/' wasmd/app/app.go
(cd wasmd && go build -o ~/devnet-bin/wasmd ./cmd/wasmd)
```

`scripts/devnet.sh` finds the binary via `WASMD_BIN`, `PATH`, or `~/devnet-bin/wasmd`.

## Run

```bash
pnpm devnet init       # fresh chain, funded keys, writes .env.devnet (gitignored)
pnpm devnet start      # rpc :26657, ws :26657/websocket, rest :1317
pnpm build:wasm        # raw Rust 1.78 build (the Docker optimizer isn't required locally)
pnpm devnet:hello      # M0 smoke test
pnpm devnet:deploy     # upload + instantiate pentos -> .env.devnet, deployments/devnet.json
PENTOS_ENV_FILE=.env.devnet pnpm tsx scripts/chain-smoke.ts
```

`.env.devnet` holds throwaway mnemonics for `deployer`, `relayer`, `operator`, `human`, `human2` and
`merchant`, an attestor key, and the endpoints. Each account starts with 1,000,000 MEC.

## Differences from ME Hub

- **No DID module.** The attestor runs with `PENTOS_DID_SOURCE=stub` on the devnet only. Against ME Hub it must use the real ME ID lookup.
- **Chain ID** is `pentos-devnet-1`. Signed payloads include the chain ID, so devnet signatures never verify on the testnet.
- **Decimals:** the devnet uses 6. Confirm ME Hub's value and set `PENTOS_MEC_DECIMALS`.

## Measured on the devnet (pentos v0.1.0, raw 1.78 build)

| Step | Gas used |
|---|---|
| BindPrincipal | ~146k |
| RegisterAgents x50 (one tx) | ~1.26M |
| Deposit | ~138k |
| SetHumanCap | ~124k |
| PaySigned (success) | ~168k |
| RevokeAll | ~124k |

The 50-pay scene: 10 succeed and 40 revert with `HumanCapExceeded`, as spec 8.10 T7 requires.

Raw events, as the gateway will parse them:

```
wasm-principal_bind:    _contract_address owner did_hash attested_until
wasm-principal_refresh: _contract_address owner did_hash attested_until
wasm-revoke_all:        _contract_address owner new_epoch
wasm-agent_register:    _contract_address owner agent epoch expiry
wasm-agent_update:      _contract_address owner agent
wasm-agent_revoke:      _contract_address owner agent
wasm-receipt:           _contract_address service_id epoch root units humans
wasm-report:            _contract_address service_id agent owner evidence_hash id counted
```

The gateway subscribes with `tm.event='Tx' AND execute._contract_address='<pentos>'` on `ws://127.0.0.1:26657` (CosmJS adds `/websocket`). CometBFT 0.37 sends attributes as plain strings. On this devnet, RevokeAll is refused at the gateway 80 to 540 ms after broadcast.

Run every devnet suite in turn with `pnpm e2e` (they share the deployer account, so they must not run in parallel).
