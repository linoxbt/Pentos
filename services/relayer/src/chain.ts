import { SigningCosmWasmClient } from '@cosmjs/cosmwasm-stargate';
import { DirectSecp256k1HdWallet, makeCosmoshubPath, type EncodeObject } from '@cosmjs/proto-signing';
import { GasPrice, type StdFee } from '@cosmjs/stargate';
import { encodeSecp256k1Pubkey, type Pubkey } from '@cosmjs/amino';
import type { Any } from 'cosmjs-types/google/protobuf/any';
import { MsgExecuteContract } from 'cosmjs-types/cosmwasm/wasm/v1/tx';
import { TxRaw } from 'cosmjs-types/cosmos/tx/v1beta1/tx';

export interface PaySignedMsg {
  pay_signed: { agent_pubkey: string; to: string; amount: string; nonce: number; expiry: number; sig: string };
}

export interface TxOutcome {
  height: number;
  code: number;
  gasUsed: number;
  log: string;
}

/** What the relayer needs from the chain. CosmJsPayChain is the real one; tests use a fake. */
export interface PayChain {
  readonly address: string;
  /** simulated gas; throws with the node's log on failure */
  simulate(msg: PaySignedMsg): Promise<number>;
  /** sign with an explicit sequence and broadcast_tx_sync; resolves to the tx hash after CheckTx */
  sendSync(msg: PaySignedMsg, fee: StdFee, sequence: number): Promise<string>;
  sequence(): Promise<number>;
  /** poll until the tx is in a block; null on timeout */
  waitTx(hash: string, timeoutMs: number): Promise<TxOutcome | null>;
  balance(): Promise<bigint>;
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

  static async connect(c: { rpc: string; mnemonic: string; prefix: string; gasPrice: string; contract: string; chainId: string; denom: string }) {
    const wallet = await DirectSecp256k1HdWallet.fromMnemonic(c.mnemonic, {
      prefix: c.prefix,
      hdPaths: [makeCosmoshubPath(0), makeCosmoshubPath(1)],
    });
    const [main, simAcc] = await wallet.getAccounts();
    const address = main!.address;
    const client = await SigningCosmWasmClient.connectWithSigner(c.rpc, wallet, { gasPrice: GasPrice.fromString(c.gasPrice) });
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

  async waitTx(hash: string, timeoutMs: number): Promise<TxOutcome | null> {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      const tx = await this.client.getTx(hash).catch(() => null);
      if (tx) return { height: tx.height, code: tx.code, gasUsed: Number(tx.gasUsed), log: tx.rawLog ?? '' };
      await new Promise((r) => setTimeout(r, 250));
    }
    return null;
  }

  async balance(): Promise<bigint> {
    return BigInt((await this.client.getBalance(this.address, this.denom)).amount);
  }

  disconnect() {
    this.client.disconnect();
  }
}
