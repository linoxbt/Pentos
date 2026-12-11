'use client';
import type { ExecuteMsg } from '@pentos/shared';
import type { ContractSigner } from './chain';
import { queryClient } from './chain';
import { BridgeError, sendAuthSign, type MePassBridge } from './mepass-bridge';

export interface TxLookup {
  getTx(hash: string): Promise<{ code: number; height: number; rawLog?: string } | null>;
}

/** How long to wait for a tx ME Pass broadcast to show up on chain. */
const CONFIRM_MS = 45_000;
const POLL_MS = 1_500;

/**
 * Sign through ME Pass, then wait for the tx on chain so a contract error (wrong owner, cap
 * exceeded...) reaches the user the same way it does with Keplr. ME Pass picks the fee itself.
 */
export function mePassSigner(
  bridge: MePassBridge,
  address: string,
  opts: { lookup?: () => Promise<TxLookup>; confirmMs?: number; pollMs?: number; sleep?: (ms: number) => Promise<void> } = {},
): ContractSigner {
  const lookup = opts.lookup ?? (queryClient as unknown as () => Promise<TxLookup>);
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  return {
    async execute(sender: string, contract: string, msg: ExecuteMsg, _fee: number, _memo: string, funds?: Array<{ denom: string; amount: string }>) {
      if (sender !== address) throw new BridgeError('failed', `ME Pass is signed in as ${address}, not ${sender}`);
      const out = await sendAuthSign(bridge, { contract, msg: msg as unknown as Record<string, unknown>, funds: funds?.map((c) => ({ denom: c.denom, amount: c.amount })) });
      // ME Pass said it signed but gave no hash we can look up: trust it, screens refetch from chain
      if (!out.txHash) return { transactionHash: '', height: 0 };
      const client = await lookup();
      const deadline = Date.now() + (opts.confirmMs ?? CONFIRM_MS);
      for (;;) {
        const tx = await client.getTx(out.txHash).catch(() => null);
        if (tx) {
          if (tx.code !== 0) throw new Error(tx.rawLog || `transaction ${out.txHash} failed with code ${tx.code}`);
          return { transactionHash: out.txHash, height: tx.height };
        }
        if (Date.now() >= deadline) return { transactionHash: out.txHash, height: 0 };
        await sleep(opts.pollMs ?? POLL_MS);
      }
    },
    disconnect() {
      bridge.close();
    },
  };
}
