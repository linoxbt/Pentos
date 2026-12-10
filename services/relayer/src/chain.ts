import { withMinFee, cometClient } from '@pentos/shared';
import { SigningCosmWasmClient } from '@cosmjs/cosmwasm-stargate';
import { DirectSecp256k1HdWallet, makeCosmoshubPath, type EncodeObject } from '@cosmjs/proto-signing';
import { GasPrice, type StdFee } from '@cosmjs/stargate';
import { encodeSecp256k1Pubkey, type Pubkey } from '@cosmjs/amino';
import type { Any } from 'cosmjs-types/google/protobuf/any';
import { MsgExecuteContract } from 'cosmjs-types/cosmwasm/wasm/v1/tx';
import { TxRaw } from 'cosmjs-types/cosmos/tx/v1beta1/tx';
import { createHash } from 'node:crypto';
import { withTimeout } from './timeout';

export interface PaySignedMsg {
  pay_signed: { agent_pubkey: string; to: string; amount: string; nonce: number; expiry: number; sig: string };
}

export interface TxOutcome {
  height: number;
  code: number;
  gasUsed: number;
  log: string;
  /**
   * The relayer's account sequence moved past this tx's sequence, but neither the
   * tx indexer nor a block scan found it, so its result is unknown.
   */
  unknown?: boolean;
}

/** Where a broadcast tx can be found: its signing sequence (and optionally a start height). */
export interface WaitHint {
  sequence?: number;
  sinceHeight?: number;
}

/** The agent registry entry the relayer needs: who is paying (audit S4). */
export interface AgentPrincipal {
  owner: string;
  did_hash: string;
}

/** What the relayer needs from the chain. CosmJsPayChain is the real one; tests use a fake. */
export interface PayChain {
  readonly address: string;
  /** simulated gas; throws with the node's log on failure */
  simulate(msg: PaySignedMsg): Promise<number>;
  /** sign with an explicit sequence and broadcast_tx_sync; resolves to the tx hash after CheckTx */
  sendSync(msg: PaySignedMsg, fee: StdFee, sequence: number): Promise<string>;
  /** the relayer account's committed sequence (lags txs still in the mempool) */
  sequence(): Promise<number>;
  /** poll until the tx is in a block; null on timeout */
  waitTx(hash: string, timeoutMs: number, hint?: WaitHint): Promise<TxOutcome | null>;
  balance(): Promise<bigint>;
  /** contract Agent query: owner and did_hash; throws with the node's log when unknown */
  agent(agentPubkey: string): Promise<AgentPrincipal>;
}

/** The chain reads waitForTx needs. Each may throw; each is called with a timeout. */
export interface TxLookup {
  /** tx indexer lookup; null when absent (or when the node runs with indexing off) */
  getTx(hash: string): Promise<TxOutcome | null>;
  height(): Promise<number>;
  /** upper-case hex sha256 of each tx in the block, in order */
  blockTxHashes(height: number): Promise<string[]>;
  blockResult(height: number, index: number): Promise<Omit<TxOutcome, 'height'>>;
  /** committed account sequence of the sender */
  sequence(): Promise<number>;
}

/**
 * Wait for a tx to land (audit P2). The tx indexer is tried first; when it has
 * nothing (indexing is often off on public nodes), new blocks are scanned for the
 * tx hash and the result read from block_results. As a last resort, a committed
 * account sequence past the tx's own sequence (seen on two polls in a row) proves
 * it was included, and the outcome is returned as `unknown`.
 */
export async function waitForTx(
  l: TxLookup,
  hash: string,
  o: { timeoutMs: number; pollMs?: number; rpcTimeoutMs?: number } & WaitHint,
): Promise<TxOutcome | null> {
  const end = Date.now() + o.timeoutMs;
  const poll = o.pollMs ?? 250;
  const rpc = o.rpcTimeoutMs ?? 5_000;
  const want = hash.toUpperCase();
  let next = o.sinceHeight;
  let seqHits = 0;
  while (Date.now() < end) {
    const tx = await withTimeout(l.getTx(want), rpc, 'getTx').catch(() => null);
    if (tx) return tx;
    try {
      const h = await withTimeout(l.height(), rpc, 'height');
      // the tx was broadcast moments ago, so it cannot be in an older block
      next ??= Math.max(1, h - 2);
      for (; next <= h && Date.now() < end; next++) {
        const i = (await withTimeout(l.blockTxHashes(next), rpc, 'block')).indexOf(want);
        if (i >= 0) return { height: next, ...(await withTimeout(l.blockResult(next, i), rpc, 'block_results')) };
      }
    } catch {
      /* transient (or pruned blocks): keep polling, the sequence check below still works */
    }
    if (o.sequence !== undefined) {
      const s = await withTimeout(l.sequence(), rpc, 'sequence').catch(() => undefined);
      seqHits = s !== undefined && s > o.sequence ? seqHits + 1 : 0;
      if (seqHits >= 2) return { height: 0, code: -1, gasUsed: 0, log: 'included (account sequence advanced) but the result could not be read', unknown: true };
    }
    await new Promise((r) => setTimeout(r, poll));
  }
  return null;
}

export class CosmJsPayChain implements PayChain {
  private accountNumber?: number;
  private simSeq?: number;

  private constructor(
    private readonly sim: { address: string; pubkey: Pubkey },
    private readonly client: SigningCosmWasmClient,
    readonly address: string,
    private readonly contract: string,
    private readonly chainId: string,
    private readonly denom: string,
  ) {}

  static async connect(c: { rpc: string; mnemonic: string; prefix: string; gasPrice: string; minFee: bigint; contract: string; chainId: string; denom: string }) {
    const wallet = await DirectSecp256k1HdWallet.fromMnemonic(c.mnemonic, {
      prefix: c.prefix,
      hdPaths: [makeCosmoshubPath(0), makeCosmoshubPath(1)],
    });
    const [main, simAcc] = await wallet.getAccounts();
    const address = main!.address;
    const client = withMinFee(await SigningCosmWasmClient.createWithSigner(await cometClient(c.rpc), wallet, { gasPrice: GasPrice.fromString(c.gasPrice) }), {
      gasPrice: c.gasPrice,
      minFee: c.minFee,
    });
    const chainId = await client.getChainId();
    if (chainId !== c.chainId) throw new Error(`RPC is on chain ${chainId}, expected ${c.chainId}`);
    // the simulator account must exist on-chain; create it once with 1 base unit
    if (!(await client.getAccount(simAcc!.address))) {
      await client.sendTokens(address, simAcc!.address, [{ denom: c.denom, amount: '1' }], 1.5, 'pentos relayer simulator account');
    }
    const sim = { address: simAcc!.address, pubkey: encodeSecp256k1Pubkey(simAcc!.pubkey) };
    return new CosmJsPayChain(sim, client, address, c.contract, c.chainId, c.denom);
  }

  private encode(msg: PaySignedMsg, sender = this.address): EncodeObject {
    return {
      typeUrl: '/cosmwasm.wasm.v1.MsgExecuteContract',
      value: MsgExecuteContract.fromPartial({
        sender,
        contract: this.contract,
        msg: new TextEncoder().encode(JSON.stringify(msg)),
        funds: [],
      }),
    };
  }

  /**
   * Simulate from the simulator account (HD index 1 of the relayer mnemonic).
   * The SDK 0.47 ante handler checks the signer's sequence against check state,
   * which moves with every pending relayer tx, so simulating as the relayer races
   * with its own broadcasts. The simulator never sends, so its sequence is stable
   * and simulations run fully in parallel. PaySigned does not depend on the
   * sender, so gas and contract checks are the same.
   */
  async simulate(msg: PaySignedMsg): Promise<number> {
    const c = this.client as unknown as {
      registry: { encodeAsAny(m: EncodeObject): Any };
      forceGetQueryClient(): { tx: { simulate(m: Any[], memo: string, pk: Pubkey, seq: number): Promise<{ gasInfo?: { gasUsed: bigint } }> } };
    };
    for (let attempt = 0; ; attempt++) {
      this.simSeq ??= (await this.client.getSequence(this.sim.address)).sequence;
      try {
        const any = c.registry.encodeAsAny(this.encode(msg, this.sim.address));
        const { gasInfo } = await c.forceGetQueryClient().tx.simulate([any], '', this.sim.pubkey, this.simSeq);
        if (!gasInfo) throw new Error('simulation returned no gas info');
        return Number(gasInfo.gasUsed);
      } catch (e) {
        if (attempt === 0 && /sequence mismatch/i.test(String((e as Error).message))) {
          this.simSeq = undefined;
          continue;
        }
        throw e;
      }
    }
  }

  async sequence(): Promise<number> {
    const s = await this.client.getSequence(this.address);
    this.accountNumber = s.accountNumber;
    return s.sequence;
  }

  async sendSync(msg: PaySignedMsg, fee: StdFee, sequence: number): Promise<string> {
    if (this.accountNumber === undefined) await this.sequence();
    const raw = await this.client.sign(this.address, [this.encode(msg)], fee, '', {
      accountNumber: this.accountNumber!,
      sequence,
      chainId: this.chainId,
    });
    return this.client.broadcastTxSync(TxRaw.encode(raw).finish());
  }

  private get lookup(): TxLookup {
    const client = this.client;
    const comet = () => (client as unknown as { forceGetCometClient(): { blockResults(h: number): Promise<{ results: readonly { code: number; gasUsed: bigint; log?: string }[] }> } }).forceGetCometClient();
    return {
      getTx: async (hash) => {
        const tx = await client.getTx(hash);
        return tx ? { height: tx.height, code: tx.code, gasUsed: Number(tx.gasUsed), log: tx.rawLog ?? '' } : null;
      },
      height: () => client.getHeight(),
      blockTxHashes: async (h) => (await client.getBlock(h)).txs.map((t) => createHash('sha256').update(t).digest('hex').toUpperCase()),
      blockResult: async (h, i) => {
        const r = (await comet().blockResults(h)).results[i];
        if (!r) throw new Error(`no result ${i} in block ${h}`);
        return { code: r.code, gasUsed: Number(r.gasUsed), log: r.log ?? '' };
      },
      sequence: () => this.sequence(),
    };
  }

  waitTx(hash: string, timeoutMs: number, hint: WaitHint = {}): Promise<TxOutcome | null> {
    return waitForTx(this.lookup, hash, { timeoutMs, ...hint });
  }

  async agent(agentPubkey: string): Promise<AgentPrincipal> {
    const v = (await this.client.queryContractSmart(this.contract, { agent: { agent_pubkey: agentPubkey } })) as AgentPrincipal;
    return { owner: v.owner, did_hash: v.did_hash };
  }

  async balance(): Promise<bigint> {
    return BigInt((await this.client.getBalance(this.address, this.denom)).amount);
  }

  disconnect() {
    this.client.disconnect();
  }
}
