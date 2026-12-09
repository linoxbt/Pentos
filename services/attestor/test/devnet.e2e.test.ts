/**
 * End to end on the local devnet (spec 6.3.1): attestor over real HTTP, then
 * BindPrincipal with the returned signature, verified by the deployed contract.
 *
 *   pnpm devnet start && pnpm --filter @pentos/attestor e2e
 */
import { resolve } from 'node:path';
import { config as loadEnv } from 'dotenv';
import { describe, expect, it } from 'vitest';
import { SigningCosmWasmClient } from '@cosmjs/cosmwasm-stargate';
import { DirectSecp256k1HdWallet } from '@cosmjs/proto-signing';
import { GasPrice } from '@cosmjs/stargate';
import { didHash, type PrincipalView } from '@pentos/shared';
import { loadConfig } from '../src/config';
import { StubMeIdSource } from '../src/meid';
import { buildServer } from '../src/server';

const enabled = process.env.PENTOS_E2E === '1';
if (enabled) loadEnv({ path: resolve(__dirname, '../../../.env.devnet') });

describe.skipIf(!enabled)('attestor -> BindPrincipal on the devnet', () => {
  it('binds a principal with a live attestation', async () => {
    const env = { ...process.env, PENTOS_DID_SOURCE: 'stub', PENTOS_DID_STUB: '1', PORT: '0', HOST: '127.0.0.1' };
    const config = loadConfig(env);
    const app = await buildServer({ config, meid: new StubMeIdSource(), logger: false });
    const url = await app.listen({ host: '127.0.0.1', port: 0 });
    try {
      const wallet = await DirectSecp256k1HdWallet.fromMnemonic(process.env.HUMAN2_MNEMONIC!, { prefix: config.prefix });
      const address = (await wallet.getAccounts())[0]!.address;

      // 1-3: console asks the attestor; it reads the (stub) DID module and signs.
      const res = await fetch(`${url}/v1/attest`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ address }),
      });
      expect(res.status).toBe(200);
      const att = await res.json();
      expect(att.did_hash).toBe(didHash(`did:me:devnet:${address}`));

      // The pubkey the attestor serves must match the contract config.
      const client = await SigningCosmWasmClient.connectWithSigner(process.env.PENTOS_RPC!, wallet, {
        gasPrice: GasPrice.fromString(process.env.PENTOS_GAS_PRICE!),
      });
      const cfg = (await client.queryContractSmart(config.contract, { config: {} })) as { attestor_pubkey: string };
      const served = (await (await fetch(`${url}/v1/pubkey`)).json()) as { attestor_pubkey_base64: string };
      expect(served.attestor_pubkey_base64).toBe(cfg.attestor_pubkey);

      // 4-5: the human signs BindPrincipal; the contract verifies the attestor signature.
      const tx = await client.execute(
        address,
        config.contract,
        { bind_principal: { did_hash: att.did_hash, expiry: att.expiry, attestor_sig: att.sig } },
        1.5,
      );
      const ev = tx.events.find((e) => e.type === 'wasm-principal_bind');
      expect(ev?.attributes.find((a) => a.key === 'did_hash')?.value).toBe(att.did_hash);

      const p = (await client.queryContractSmart(config.contract, { principal: { owner: address } })) as PrincipalView;
      expect(p.bound).toBe(true);
      expect(p.did_hash).toBe(att.did_hash);
      expect(p.attested_until).toBe(att.expiry);
      console.log(`bind tx ${tx.transactionHash} (gas ${tx.gasUsed})`);

      // A tampered attestation (another owner) is rejected on-chain.
      const other = await DirectSecp256k1HdWallet.fromMnemonic(process.env.MERCHANT_MNEMONIC!, { prefix: config.prefix });
      const otherAddr = (await other.getAccounts())[0]!.address;
      const otherClient = await SigningCosmWasmClient.connectWithSigner(process.env.PENTOS_RPC!, other, {
        gasPrice: GasPrice.fromString(process.env.PENTOS_GAS_PRICE!),
      });
      await expect(
        otherClient.execute(otherAddr, config.contract, { bind_principal: { did_hash: att.did_hash, expiry: att.expiry, attestor_sig: att.sig } }, 1.5),
      ).rejects.toThrow(/InvalidSignature/);
    } finally {
      await app.close();
    }
  }, 60_000);
});
