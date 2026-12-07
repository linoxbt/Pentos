import PQueue from 'p-queue';
import { bech32 } from 'bech32';
import { calculateFee, GasPrice, type StdFee } from '@cosmjs/stargate';
import { parseContractError, payPayload, verifyPayload } from '@pentos/shared';
import type { PayChain, PaySignedMsg } from './chain';

export interface PayIntent {
  agent_pubkey: string;
  to: string;
  amount: string;
  nonce: number;
  expiry: number;
  sig: string;
}

export interface PayOk {
  tx_hash: string;
  height: number;
  gas_used: number;
}

/** An HTTP-mappable refusal. `reason` is a contract error name or a relayer code. */
export class RelayError extends Error {
  constructor(
    readonly status: number,
    readonly reason: string,
    readonly extra: Record<string, unknown> = {},
  ) {
    super(`${status} ${reason}`);
    this.name = 'RelayError';
  }
  body() {
    return { reason: this.reason, ...this.extra };
  }
}

export interface Logger {
  info(obj: object, msg?: string): void;
  warn(obj: object, msg?: string): void;
  error(obj: object, msg?: string): void;
}

export interface RelayerOptions {
  chain: PayChain;
  chainId: string;
  contract: string;
  prefix: string;
  gasPrice: string;
  gasMultiplier?: number;
  /** max intents waiting behind one agent's mutex before 429 */
  maxQueuedPerAgent?: number;
  txTimeoutMs?: number;
  alertBelow?: bigint;
  logger?: Logger;
  /** seconds clock, for tests */
  now?: () => number;
}

const PUBKEY = /^0[23][0-9a-f]{64}$/;
const SIG = /^[0-9a-f]{128}$/;
const AMOUNT = /^[1-9][0-9]{0,38}$/;
const U128_MAX = (1n << 128n) - 1n;
const silent: Logger = { info() {}, warn() {}, error() {} };

/** A short, single-line excerpt of a chain error for clients. Never includes secrets (there are none in logs). */
function detail(log: string): string {
  return log.replace(/\s+/g, ' ').slice(0, 300);
}

export class Relayer {
  readonly queue = new PQueue({ concurrency: 1 });
  private readonly locks = new Map<string, { tail: Promise<void>; waiting: number }>();
  private nextSeq?: number;
  private readonly price: GasPrice;
  private readonly mult: number;
  private readonly maxQueued: number;
  private readonly timeout: number;
  private log: Logger;
  private readonly now: () => number;
  private sinceBalanceCheck = 0;
  stats = { submitted: 0, succeeded: 0, failedOnChain: 0, refused: 0 };

  constructor(private readonly o: RelayerOptions) {
    this.price = GasPrice.fromString(o.gasPrice);
    this.mult = o.gasMultiplier ?? 1.5;
    this.maxQueued = o.maxQueuedPerAgent ?? 5;
    this.timeout = o.txTimeoutMs ?? 30_000;
    this.log = o.logger ?? silent;
    this.now = o.now ?? (() => Math.floor(Date.now() / 1000));
  }

  /** Spec 10 step 1, plus a local signature check so bad intents never cost gas. */
  validate(i: Partial<PayIntent>): PayIntent {
    const bad = (field: string): never => {
      throw new RelayError(400, 'invalid_intent', { field });
    };
    if (typeof i.agent_pubkey !== 'string' || !PUBKEY.test(i.agent_pubkey)) bad('agent_pubkey');
    if (typeof i.to !== 'string') bad('to');
    try {
      const { prefix, words } = bech32.decode(i.to!, 90);
      const len = bech32.fromWords(words).length;
      if (prefix !== this.o.prefix || (len !== 20 && len !== 32) || i.to !== i.to!.toLowerCase()) bad('to');
    } catch (e) {
      if (e instanceof RelayError) throw e;
      bad('to');
    }
    if (typeof i.amount !== 'string' || !AMOUNT.test(i.amount) || BigInt(i.amount) > U128_MAX) bad('amount');
    if (!Number.isSafeInteger(i.nonce) || i.nonce! < 1) bad('nonce');
    if (!Number.isSafeInteger(i.expiry)) bad('expiry');
    if (i.expiry! <= this.now()) throw new RelayError(400, 'IntentExpired');
    if (typeof i.sig !== 'string' || !SIG.test(i.sig)) bad('sig');
    const intent = i as PayIntent;
    const payload = payPayload({
      chainId: this.o.chainId,
      contract: this.o.contract,
      agentPubkey: intent.agent_pubkey,
      to: intent.to,
      amount: intent.amount,
      nonce: intent.nonce,
      expiry: intent.expiry,
    });
    if (!verifyPayload(intent.agent_pubkey, payload, intent.sig)) throw new RelayError(400, 'InvalidSignature');
    return intent;
  }

  /** One intent at a time per agent, so its nonces land in order (spec 10 step 4). */
  private async withAgentLock<T>(pk: string, fn: () => Promise<T>): Promise<T> {
    const entry = this.locks.get(pk) ?? { tail: Promise.resolve(), waiting: 0 };
    if (entry.waiting >= this.maxQueued) throw new RelayError(429, 'agent_busy');
    let release!: () => void;
    const mine = new Promise<void>((r) => (release = r));
    const prev = entry.tail;
    entry.tail = prev.then(() => mine);
    entry.waiting++;
    this.locks.set(pk, entry);
    await prev;
    try {
      return await fn();
    } finally {
      entry.waiting--;
      release();
      if (entry.waiting === 0) this.locks.delete(pk);
    }
  }

  /** Use the server's logger (set by buildServer when none was given). */
  attachLogger(log: Logger): void {
    if (this.log === silent) this.log = log;
  }

  fee(simulatedGas: number): StdFee {
    return calculateFee(Math.ceil(simulatedGas * this.mult), this.price);
  }

  /** Sign and broadcast_tx_sync in sequence order (p-queue, concurrency 1). */
  private submit(msg: PaySignedMsg, fee: StdFee): Promise<string> {
    return this.queue.add(async () => {
      const chain = this.o.chain;
      for (let attempt = 0; ; attempt++) {
        const seq = this.nextSeq ?? (await chain.sequence());
        try {
          const hash = await chain.sendSync(msg, fee, seq);
          this.nextSeq = seq + 1;
          return hash;
        } catch (e) {
          const m = String((e as Error).message);
          this.nextSeq = undefined;
          if (attempt === 0 && /sequence mismatch|incorrect account sequence/i.test(m)) continue;
          const name = parseContractError(m);
          if (name) throw new RelayError(400, name, { detail: detail(m) });
          this.log.error({ err: detail(m) }, 'broadcast rejected');
          throw new RelayError(502, 'broadcast_failed', { detail: detail(m) });
        }
      }
    }) as Promise<string>;
  }

  /** Spec 10 step 2. Runs in parallel across agents; only signing and broadcasting are queued. */
  private async simulate(msg: PaySignedMsg): Promise<number> {
    try {
      return await this.o.chain.simulate(msg);
    } catch (e) {
      const m = String((e as Error).message);
      const name = parseContractError(m);
      this.stats.refused++;
      if (name) throw new RelayError(400, name, { detail: detail(m) });
      this.log.warn({ err: detail(m) }, 'simulation failed');
      throw new RelayError(502, 'chain_unavailable', { detail: detail(m) });
    }
  }

  /** Spec 10: validate, simulate, broadcast, wait for the block. Throws RelayError. */
  async pay(raw: Partial<PayIntent>): Promise<PayOk> {
    const intent = this.validate(raw);
    return this.withAgentLock(intent.agent_pubkey, async () => {
      const msg: PaySignedMsg = { pay_signed: { ...intent } };
      const gas = await this.simulate(msg);
      const hash = await this.submit(msg, this.fee(gas));
      this.stats.submitted++;
      const tx = await this.o.chain.waitTx(hash, this.timeout);
      if (!tx) {
        this.nextSeq = undefined; // the tx may have been dropped; resync before the next one
        throw new RelayError(504, 'tx_timeout', { tx_hash: hash });
      }
      if (tx.code !== 0) {
        // simulation passed against the last block, but an earlier tx in this block
        // used the cap (the 50-agent demo): it lands and reverts.
        this.stats.failedOnChain++;
        throw new RelayError(400, parseContractError(tx.log) ?? 'ExecutionFailed', {
          tx_hash: hash,
          height: tx.height,
          detail: detail(tx.log),
        });
      }
      this.stats.succeeded++;
      this.log.info({ agent: intent.agent_pubkey.slice(0, 16), to: intent.to, amount: intent.amount, tx_hash: hash }, 'pay ok');
      void this.checkBalance();
      return { tx_hash: hash, height: tx.height, gas_used: tx.gasUsed };
    });
  }

  /** Every 10 successful pays, warn when the relayer float is low (spec 10 step 5). */
  private async checkBalance(force = false): Promise<void> {
    if (!force && ++this.sinceBalanceCheck < 10) return;
    this.sinceBalanceCheck = 0;
    try {
      const b = await this.o.chain.balance();
      if (this.o.alertBelow !== undefined && b < this.o.alertBelow) {
        this.log.warn({ balance: b.toString(), relayer: this.o.chain.address }, 'RELAYER BALANCE LOW: top up (keep >= 5 MEC)');
      }
    } catch {
      /* status endpoint will show it */
    }
  }

  async status() {
    return {
      relayer_address: this.o.chain.address,
      balance_umec: (await this.o.chain.balance()).toString(),
      chain_id: this.o.chainId,
      contract: this.o.contract,
      queue: { pending: this.queue.pending, size: this.queue.size },
      stats: this.stats,
    };
  }
}
