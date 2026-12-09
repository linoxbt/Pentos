import { afterEach, expect } from 'vitest';
import { payPayload, pubkeyFromPrivate, signPayload } from '@pentos/shared';
import { Relayer, RelayError, type Logger, type PayIntent, type RelayerOptions } from '../src/relay';
import { FakePayChain } from './fake';

export const CHAIN_ID = 'pentos-devnet-1';
export const CONTRACT = 'me1nc5tatafv6eyq7llkr2gv50ff9e22mnf70qgjlv737ktmt4eswrq56km49';
export const MERCHANT = 'me18tpd7kaxwc327s0lyretk9hegvduhg8zv26kmx';
/** a bech32 address used as a human's owner address */
export const OWNER = 'me1864pmsumqweswrd3esnfz94f82s0snaxmd8ej9';

const chains: FakePayChain[] = [];
afterEach(() => chains.splice(0).forEach((c) => c.stop()));

export function setup(opts: Partial<Omit<RelayerOptions, 'chain'>> & { blockMs?: number } = {}) {
  const { blockMs, ...rest } = opts;
  const chain = new FakePayChain(blockMs);
  chains.push(chain);
  const relayer = new Relayer({ chain, chainId: CHAIN_ID, contract: CONTRACT, prefix: 'me', gasPrice: '0.02umec', txTimeoutMs: 2000, ...rest });
  return { chain, relayer };
}

export function intent(sk: string, over: Partial<PayIntent> & { nonce: number }): PayIntent {
  const base = { agent_pubkey: pubkeyFromPrivate(sk), to: MERCHANT, amount: '10000', expiry: Math.floor(Date.now() / 1000) + 120, ...over };
  const sig = signPayload(
    sk,
    payPayload({ chainId: CHAIN_ID, contract: CONTRACT, agentPubkey: base.agent_pubkey, to: base.to, amount: base.amount, nonce: base.nonce, expiry: base.expiry }),
  );
  return { ...base, sig };
}

export async function refusal(p: Promise<unknown>): Promise<RelayError> {
  const e = await p.then(() => undefined, (x: unknown) => x);
  expect(e).toBeInstanceOf(RelayError);
  return e as RelayError;
}

export function fund(chain: FakePayChain, human: string, cap: bigint, vault = 1_000_000n) {
  chain.humanCap.set(human, cap);
  chain.vault.set(human, vault);
}

export function memoryLogger() {
  const lines: Array<{ level: 'info' | 'warn' | 'error'; msg?: string; obj: object }> = [];
  const log: Logger = {
    info: (obj, msg) => lines.push({ level: 'info', obj, msg }),
    warn: (obj, msg) => lines.push({ level: 'warn', obj, msg }),
    error: (obj, msg) => lines.push({ level: 'error', obj, msg }),
  };
  return { log, lines };
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
