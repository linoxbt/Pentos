# Pentos as an ME Pass mini app

Inside the ME Pass app, the Pentos console uses the ME Open Platform **Unified JSBridge**: the app tells the page which address is logged in, and signs each transaction itself in its own confirmation sheet. No extension, no recovery phrase in the browser.

This works only once Pentos is **listed as a mini app** on the ME Open Platform, and signing is enabled for it. ME's docs say signing is approved per project ("do not assume that signing ... can be enabled directly for every project"). Until then, ME Pass users connect with Keplr.

## What the code does

| Step | Where | Behaviour |
|---|---|---|
| Detect the app | `apps/demo/lib/mepass-bridge.ts` → `bridgeChannel` | Looks for the documented channels in order: `window.flutter_inappwebview.callHandler('jsToApp')`, `window.webkit.messageHandlers.jsToApp`, then `window.jsToApp` / `window.JSBright` / `window.MyKotlinObject`. Outside the app nothing changes |
| Connect | `apps/demo/lib/wallet.tsx` | Inside the app the console connects on load, without a picker: `getUserInfo` returns the logged-in `me1…` address. The session token it also returns is dropped, never stored |
| Sign | `sendAuthSign` → `apps/demo/lib/mepass-signer.ts` | Every console action (bind, register agents, edit, cap, deposit, withdraw, kill switch) is one `MsgExecuteContract` on the Pentos contract: `{ type, contract, msg, funds }`, with `funds` in umec (smallest units). ME Pass picks the fee |
| Confirm | `mepass-signer.ts` | If `txnData` holds a tx hash, the console waits for the tx on chain and shows the contract's own error when it failed. If ME Pass returns no recognisable hash, the console trusts the success and refetches from chain |
| Replies | `window.MeConnect` | Matched to each call by `methodId` (route + timestamp + counter), which the app must echo. Any `MeConnect` handler already on the page keeps working |
| Timeouts | | 5 s for `getUserInfo`, 3 minutes for a signature. Signatures are never retried, so the user is never asked to confirm twice |
| Errors | `explainBridgeError` | "You declined in ME Pass" for a cancel; a timeout says signing may not be enabled yet for this mini app; any other failure shows ME Pass's own message |

Tests: `apps/demo/test/mepass.test.ts` (channels, methodId matching, timeouts, address checks, request shape, cancel vs failure, tx confirmation). The live-testnet check `pnpm --filter @pentos/demo e2e:testnet` with `WALLET=mepass` puts a simulated ME Pass container around the real site: it answers `getUserInfo`, signs and broadcasts each `sendAuthSign`, and runs register, cap, deposit, ticket quota, relayer payment and the kill switch on the testnet.

## Listing Pentos (needs you, logged in with ME Pass)

1. **Developer login.** Open the [ME Open Platform](https://mepassportal-open.mec.me/en-US/login) and log in by scanning the QR code with ME Pass. ME's guide uses the UAT portal for the first round of testing: https://me-open-portal.meuat.xyz
2. **Create the app.** Name: `Pentos`. Description (one sentence): "Every AI agent answers to a human: bind your ME ID, register agents, cap their spending and stop them all at once." Logo: `apps/demo/public/brand/pentos-512.png` (512 px, also served at https://pentos-linoxbt1.vercel.app/brand/pentos-512.png). Callback address (HTTPS, required, max 100 characters): `https://pentos-linoxbt1.vercel.app/console`.
3. **Development version.** Point it at `https://pentos-linoxbt1.vercel.app/console`. Version note: "First release: ME ID binding, agent registry, spending caps and kill switch".
4. **Ask for signing.** Request the `sendAuthSign` capability with type `MsgExecuteContract` on the Pentos contract (address in `deployments/testnet.json`, later the mainnet one). Say Pentos needs it for every console action.
5. **UAT joint debugging.** Open Pentos inside ME Pass from the platform's test entry. The console should connect by itself and show your address in the header. Try "Refresh binding" or registering one agent: ME Pass should show its confirmation sheet.
6. **Submit for review.** ME says review takes 1 to 5 business days.

## Open questions for ME

- **Which network ME Pass signs on.** Pentos runs on the ME Hub testnet (`mechain_400-1`). If ME Pass mini apps only sign on mainnet, Pentos needs a mainnet deployment (contract, attestor and relayer settings) before ME Pass signing can be used.
- **What `txnData` contains.** The code accepts a bare tx hash, `0x`-prefixed, or JSON with `txhash` / `transactionHash` / `hash`. Anything else is treated as a success without on-chain confirmation.
- **Fee payer.** `sendAuthSign` has a `feePayer` field. Pentos leaves it unset, so the user pays the fee. ME offers gas subsidies for early apps; if granted, this is where it would go.
