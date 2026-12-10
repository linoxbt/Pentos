# Local devnet

A local CosmWasm devnet (wasmd with ME Hub settings): `wasmd` v0.43.0 (wasmvm 1.4.1, the VM ME Hub runs), built with
bech32 prefix `me`, a single validator, denom `umec`, 1-second blocks and min gas price `0.02umec`.
Everything runs locally. Nothing here touches the ME testnet, and nothing has run on the ME testnet yet (ME has not
published a testnet RPC endpoint).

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
pnpm devnet start      # rpc :26657, ws :26657/websocket, rest :1317 (also: stop, restart, reset, status)
pnpm build:wasm        # raw Rust 1.78 build (the Docker optimizer isn't required locally)
pnpm devnet:hello      # M0 smoke test
pnpm devnet:deploy     # upload + instantiate pentos -> .env.devnet, deployments/devnet.json
pnpm devnet:service    # register (and verify) the TicketDrop service at http://127.0.0.1:3000
PENTOS_ENV_FILE=.env.devnet pnpm tsx scripts/chain-smoke.ts
```

`.env.devnet` holds throwaway mnemonics and addresses for `deployer`, `relayer`, `operator`, `human`, `human2` and
`merchant`, an attestor key, the endpoints, `PENTOS_EPOCH_SECS=30` and the DID stub switches
(`PENTOS_DID_SOURCE=stub`, `PENTOS_DID_STUB=1`). Each account starts with 1,000,000 MEC. `pnpm devnet:deploy`
instantiates with `epoch_secs` from `PENTOS_EPOCH_SECS`, so the devnet contract has 30 s receipt epochs (the default
elsewhere is 600 s, and it cannot be changed after instantiate).

Because `.env.devnet` sets `HUMAN_MNEMONIC` and `HUMAN2_MNEMONIC`, the swarm and the demo e2e use those two humans.
For fresh humans in every e2e run, blank both: `HUMAN_MNEMONIC= HUMAN2_MNEMONIC= pnpm --filter @pentos/demo e2e`.

## Differences from ME Hub

- **No DID module.** The attestor runs with `PENTOS_DID_SOURCE=stub` and `PENTOS_DID_STUB=1` on the devnet only; it refuses the stub on any `mechain_*` chain ID or without the flag. Against ME Hub it must use the real ME ID lookup, which has not been tried against a real chain yet.
- **Chain ID** is `pentos-devnet-1`. Signed payloads include the chain ID, so devnet signatures never verify on the testnet.
- **Receipt epochs** are 30 s (`PENTOS_EPOCH_SECS=30`) so the e2e can post a receipt within a run; the default is 600 s.
- **Decimals:** the devnet uses 6; ME Hub uses 8. `PENTOS_MEC_DECIMALS` defaults by chain ID.

## Measured on the devnet (pentos v0.2.0, raw 1.78 build, code ID 4)

| Step | Gas used |
|---|---|
| BindPrincipal | ~146k |
| RegisterAgents x50 (one tx, 50 key-possession signatures checked) | ~1.36M |
| Deposit | ~135k |
| SetHumanCap | ~124k |
| PaySigned (success) | ~166k |
| RevokeAll | ~124k |

The 50-pay scene: 10 succeed and 40 revert with `HumanCapExceeded`, as spec 8.10 T7 requires.

Raw events, as the gateway parses them:

```
wasm-principal_bind:    _contract_address owner did_hash attested_until
wasm-principal_refresh: _contract_address owner did_hash attested_until
wasm-principal_detach:  _contract_address owner did_hash reason new_epoch   (reason: rebind | admin_unbind)
wasm-principal_unbind:  _contract_address did_hash owner admin
wasm-revoke_all:        _contract_address owner new_epoch
wasm-agent_register:    _contract_address owner agent epoch expiry
wasm-agent_update:      _contract_address owner agent
wasm-agent_revoke:      _contract_address owner agent counted
wasm-policy_update:     _contract_address service_id policy_hash
wasm-receipt:           _contract_address service_id epoch root units humans
wasm-report:            _contract_address service_id agent owner evidence_hash id counted
```

The gateway subscribes with `tm.event='Tx' AND execute._contract_address='<pentos>'` on `ws://127.0.0.1:26657` (CosmJS adds `/websocket`). CometBFT 0.37 sends attributes as plain strings. On this devnet the first agent is refused at the gateway 0.51 to 1.07 s after the RevokeAll broadcast and all 50 within 0.77 to 1.42 s, block time included (README **Run records**).

Run every devnet suite in turn with `pnpm e2e` (they share the deployer account, so they must not run in parallel).
