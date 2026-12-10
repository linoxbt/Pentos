/**
 * Transactions the service operator signs: SubmitReceipt (spec 11.6) and
 * Report (spec 11.7). One queue, so the operator account's sequence stays ordered.
 */
import { cometClient, withMinFee } from '@pentos/shared';

export interface ReceiptMsg {
  service_id: string;
  epoch: number;
  merkle_root: string;
  total_units: number;
  humans: number;
}

export interface ReportMsg {
  service_id: string;
  agent_pubkey: string;
  evidence_hash: string;
}

export interface ChainWriter {
  readonly address: string;
  submitReceipt(m: ReceiptMsg): Promise<{ txHash: string }>;
  report(m: ReportMsg): Promise<{ txHash: string; id: number; counted: boolean }>;
}

export interface OperatorConfig {
  mnemonic: string;
  gasPrice?: string;
  /** flat fee floor in base units (ME Hub: 10000; see @pentos/shared fee.ts) */
  minFee?: bigint;
  prefix?: string;
}

export class CosmWasmChainWriter implements ChainWriter {
  private constructor(
    private readonly client: import('@cosmjs/cosmwasm-stargate').SigningCosmWasmClient,
    readonly address: string,
    private readonly contract: string,
    private readonly queue: import('p-queue').default,
  ) {}

  static async connect(c: OperatorConfig & { rpc: string; contract: string }): Promise<CosmWasmChainWriter> {
    const [{ SigningCosmWasmClient }, { DirectSecp256k1HdWallet }, { GasPrice }, { default: PQueue }] = await Promise.all([
      import('@cosmjs/cosmwasm-stargate'),
      import('@cosmjs/proto-signing'),
      import('@cosmjs/stargate'),
      import('p-queue'),
    ]);
    const wallet = await DirectSecp256k1HdWallet.fromMnemonic(c.mnemonic, { prefix: c.prefix ?? 'me' });
    const address = (await wallet.getAccounts())[0]!.address;
    const gasPrice = c.gasPrice ?? '0.02umec';
    const client = withMinFee(await SigningCosmWasmClient.createWithSigner(await cometClient(c.rpc), wallet, { gasPrice: GasPrice.fromString(gasPrice) }), {
      gasPrice,
      minFee: c.minFee ?? 0n,
    });
    return new CosmWasmChainWriter(client, address, c.contract, new PQueue({ concurrency: 1 }));
  }

  private exec(msg: object) {
    return this.queue.add(() => this.client.execute(this.address, this.contract, msg, 1.5)) as ReturnType<
      typeof this.client.execute
    >;
  }

  async submitReceipt(m: ReceiptMsg) {
    const r = await this.exec({ submit_receipt: m });
    return { txHash: r.transactionHash };
  }

  async report(m: ReportMsg) {
    const r = await this.exec({ report: m });
    const ev = r.events.find((e) => e.type === 'wasm-report');
    const a = (k: string) => ev?.attributes.find((x) => x.key === k)?.value;
    return { txHash: r.transactionHash, id: Number(a('id') ?? 0), counted: a('counted') === 'true' };
  }
}
