import PQueue from 'p-queue';
import { bech32 } from 'bech32';
import { calculateFee, GasPrice, type StdFee } from '@cosmjs/stargate';
import { parseContractError, payPayload, verifyPayload, floorFee } from '@pentos/shared';
import type { AgentPrincipal, PayChain, PaySignedMsg } from './chain';
import { DEFAULT_BUDGET, GasBudget, type BudgetLimits, type BudgetRefusal } from './budget';
import { TimeoutError, withTimeout } from './timeout';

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
  /** flat fee floor in base units (ME Hub refuses fees under 10000 umec) */
  minFee?: bigint;
  gasMultiplier?: number;
  /** max intents waiting behind one agent's mutex before 429 */
  maxQueuedPerAgent?: number;
  txTimeoutMs?: number;
  /** log an alert below this balance (spec 10: 1 MEC) */
  alertBelow?: bigint;
  /** log a warning below this recommended float (spec 10: 5 MEC) */
  keepAbove?: bigint;
  /** per-principal and per-agent rolling budgets (audit S4) */
  budget?: Partial<BudgetLimits>;
  /** smallest payment the relayer pays gas for, in base units (default 1000) */
  minAmount?: bigint;
  /** relay payments to the paying human's own owner address (default false) */
  allowSelfPay?: boolean;
  /** timeout for each chain RPC call: simulate, sequence, broadcast, queries (default 10 s) */
  rpcTimeoutMs?: number;
  /** how long an agent's owner lookup is cached (default 5 min) */
  principalCacheMs?: number;
  logger?: Logger;
  /** seconds clock, for tests */
  now?: () => number;
  /** milliseconds clock for budgets and caches, for tests */
  nowMs?: () => number;
}

const PUBKEY = /^0[23][0-9a-f]{64}$/;
const SIG = /^[0-9a-f]{128}$/;
const AMOUNT = /^[1-9][0-9]{0,38}$/;
const U128_MAX = (1n << 128n) - 1n;
/** CheckTx: "account sequence mismatch, expected 7, got 5: incorrect account sequence" */
const SEQ_MISMATCH = /account sequence mismatch,? expected (\d+),? got (\d+)/i;
const LOW_FUNDS = /insufficient fee|insufficient funds/i;
const silent: Logger = { info() {}, warn() {}, error() {} };

/** A short, single-line excerpt of a chain error for clients. Never includes secrets (there are none in logs). */
function detail(log: string): string {
  return log.replace(/\s+/g, ' ').slice(0, 300);
}

export class Relayer {
  readonly queue: PQueue;
  private readonly locks = new Map<string, { tail: Promise<void>; waiting: number }>();
  /** next relayer account sequence; only read and written inside queue tasks */
  private nextSeq?: number;
  private readonly price: GasPrice;
  private readonly mult: number;
  private readonly maxQueued: number;
  private readonly timeout: number;
  private readonly rpcTimeout: number;
  private readonly minAmount: bigint;
  private readonly budget: GasBudget;
  private readonly principals = new Map<string, { v: AgentPrincipal; exp: number }>();
  private log: Logger;
  private readonly now: () => number;
  private readonly nowMs: () => number;
  private lastFundsCheck = -Infinity;
  stats = { submitted: 0, succeeded: 0, failedOnChain: 0, refused: 0, budgetRefused: 0 };

  constructor(private readonly o: RelayerOptions) {
    this.price = GasPrice.fromString(o.gasPrice);
    this.mult = o.gasMultiplier ?? 1.5;
    this.maxQueued = o.maxQueuedPerAgent ?? 5;
    this.timeout = o.txTimeoutMs ?? 30_000;
    this.rpcTimeout = o.rpcTimeoutMs ?? 10_000;
    this.minAmount = o.minAmount ?? 1000n;
    this.log = o.logger ?? silent;
    this.now = o.now ?? (() => Math.floor(Date.now() / 1000));
    this.nowMs = o.nowMs ?? Date.now;
    this.budget = new GasBudget({ ...DEFAULT_BUDGET, ...o.budget }, this.nowMs);
    // Backstop (audit P2): a queue task is already bounded by its per-call timeouts
    // (one sequence read, at most three broadcasts); if it still overruns, its
    // signal aborts, it may no longer touch nextSeq, and the slot frees.
    this.queue = new PQueue({ concurrency: 1, timeout: this.rpcTimeout * 5 + 1_000 });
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
    // the relayer pays several thousand umec of gas per payment: dust is not worth relaying (audit S4)
    if (BigInt(intent.amount) < this.minAmount) {
      throw new RelayError(400, 'amount_below_minimum', { min_amount: this.minAmount.toString() });
    }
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
    return floorFee(calculateFee(Math.ceil(simulatedGas * this.mult), this.price), this.o.minFee ?? 0n, this.price.denom);
  }

  /** Run one chain call with the RPC timeout; a hang becomes 504 chain_timeout (audit P2). */
  private async rpc<T>(p: Promise<T>, label: string): Promise<T> {
    try {
      return await withTimeout(p, this.rpcTimeout, label);
    } catch (e) {
      if (e instanceof TimeoutError) throw new RelayError(504, 'chain_timeout', { detail: e.message });
      throw e;
    }
  }

  /** Who pays for this agent: the contract's Agent query, cached (audit S4). */
  private async principal(pk: string): Promise<AgentPrincipal> {
    const hit = this.principals.get(pk);
    if (hit && hit.exp > this.nowMs()) return hit.v;
    let v: AgentPrincipal;
    try {
      v = await this.rpc(this.o.chain.agent(pk), 'agent query');
    } catch (e) {
      if (e instanceof RelayError) throw e;
      const m = String((e as Error).message);
      const name = parseContractError(m) ?? (/not found/i.test(m) ? 'AgentNotFound' : undefined);
      if (name) throw new RelayError(400, name, { detail: detail(m) });
      this.log.warn({ err: detail(m) }, 'agent query failed');
      throw new RelayError(502, 'chain_unavailable', { detail: detail(m) });
    }
    if (this.principals.size >= 10_000) this.principals.clear();
    this.principals.set(pk, { v, exp: this.nowMs() + (this.o.principalCacheMs ?? 300_000) });
    return v;
  }

  /**
   * Sign and broadcast_tx_sync in sequence order (p-queue, concurrency 1).
   * `nextSeq` is only touched inside queue tasks, and never after the task's
   * signal aborted (queue timeout), so tasks cannot clobber each other (audit B3).
   */
  private submit(msg: PaySignedMsg, fee: StdFee): Promise<{ hash: string; seq: number }> {
    const task = async ({ signal }: { signal?: AbortSignal }) => {
      const chain = this.o.chain;
      const set = (v: number | undefined) => {
        if (!signal?.aborted) this.nextSeq = v;
      };
      for (let attempt = 0; ; attempt++) {
        if (this.nextSeq === undefined) set(await this.rpc(chain.sequence(), 'sequence'));
        const seq = this.nextSeq!;
        try {
          const hash = await withTimeout(chain.sendSync(msg, fee, seq), this.rpcTimeout, 'broadcast');
          set(seq + 1);
          return { hash, seq };
        } catch (e) {
          const m = String((e as Error).message);
          if (e instanceof TimeoutError) {
            // unknown whether it reached the mempool: resync before the next one
            set(undefined);
            this.log.error({ err: m }, 'broadcast timed out');
            throw new RelayError(504, 'broadcast_timeout', { detail: detail(m) });
          }
          const mismatch = SEQ_MISMATCH.exec(m);
          if (mismatch) {
            // CheckTx says which sequence it expects, counting txs still in the
            // mempool; the committed sequence from a query would lag behind them.
            set(Number(mismatch[1]));
            if (attempt < 2) continue;
          } else if (/incorrect account sequence/i.test(m)) {
            set(undefined);
            if (attempt < 2) continue;
          } else {
            // a CheckTx rejection ("failed with code N") did not use the sequence;
            // anything else (a network error) leaves it unknown
            set(/failed with code \d+/i.test(m) ? seq : undefined);
          }
          if (LOW_FUNDS.test(m)) void this.checkBalance('broadcast');
          const name = parseContractError(m);
          if (name) throw new RelayError(400, name, { detail: detail(m) });
          this.log.error({ err: detail(m) }, 'broadcast rejected');
          throw new RelayError(502, 'broadcast_failed', { detail: detail(m) });
        }
      }
    };
    return (this.queue.add(task) as Promise<{ hash: string; seq: number }>).catch((e: unknown) => {
      if (e instanceof RelayError) throw e;
      if ((e as Error)?.name === 'TimeoutError') {
        // the queue's backstop fired; whatever the task did is unknown
        this.resync();
        throw new RelayError(504, 'broadcast_timeout', { detail: 'relayer queue task timed out' });
      }
      throw e;
    });
  }

  /** Forget the cached sequence, in queue order (never under a running task's feet). */
  private resync(): void {
    void this.queue.add(() => {
      this.nextSeq = undefined;
    });
  }

  /** Spec 10 step 2. Runs in parallel across agents; only signing and broadcasting are queued. */
  private async simulate(msg: PaySignedMsg): Promise<number> {
    try {
      return await this.rpc(this.o.chain.simulate(msg), 'simulate');
    } catch (e) {
      if (e instanceof RelayError) throw e;
      const m = String((e as Error).message);
      const name = parseContractError(m);
      this.stats.refused++;
      if (name) throw new RelayError(400, name, { detail: detail(m) });
      this.log.warn({ err: detail(m) }, 'simulation failed');
      throw new RelayError(502, 'chain_unavailable', { detail: detail(m) });
    }
  }

  private overBudget(r: BudgetRefusal): RelayError {
    this.stats.budgetRefused++;
    return new RelayError(429, `${r.scope}_budget_exceeded`, { limit: r.limit, retry_after: r.retryAfterSecs });
  }

  /** Spec 10: validate, simulate, broadcast, wait for the block. Throws RelayError. */
  async pay(raw: Partial<PayIntent>): Promise<PayOk> {
    const intent = this.validate(raw);
    return this.withAgentLock(intent.agent_pubkey, async () => {
      const who = await this.principal(intent.agent_pubkey);
      if (!this.o.allowSelfPay && intent.to === who.owner) {
        throw new RelayError(400, 'self_payment_refused', { detail: "the relayer does not pay gas for payments to the paying human's own address" });
      }
      const principal = who.did_hash ? `did:${who.did_hash}` : `owner:${who.owner}`;
      const pre = this.budget.check(principal, intent.agent_pubkey, 0);
      if (pre) throw this.overBudget(pre);

      const msg: PaySignedMsg = { pay_signed: { ...intent } };
      const fee = this.fee(await this.simulate(msg));
      const held = this.budget.reserve(principal, intent.agent_pubkey, Number(fee.gas));
      if (!('release' in held)) throw this.overBudget(held);
      let sent: { hash: string; seq: number };
      try {
        sent = await this.submit(msg, fee);
      } catch (e) {
        // a refused broadcast cost nothing; a timed-out one may have, so it stays counted
        if (!(e instanceof RelayError && e.reason === 'broadcast_timeout')) held.release();
        throw e;
      }
      const { hash, seq } = sent;
      this.stats.submitted++;
      const tx = await this.o.chain.waitTx(hash, this.timeout, { sequence: seq });
      if (!tx) {
        this.resync(); // the tx may have been dropped: resync before the next one, in queue order
        throw new RelayError(504, 'tx_timeout', { tx_hash: hash });
      }
      if (tx.unknown) throw new RelayError(502, 'tx_result_unknown', { tx_hash: hash, detail: tx.log });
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
      return { tx_hash: hash, height: tx.height, gas_used: tx.gasUsed };
    });
  }

  /**
   * Spec 10 step 5: alert in the logs below 1 MEC, warn below the 5 MEC float.
   * Runs on a timer (startBalanceMonitor) and after broadcasts refused for low
   * funds, so it also fires when the relayer is too broke to pay anything.
   */
  async checkBalance(trigger: 'timer' | 'broadcast' | 'boot' = 'timer'): Promise<bigint | undefined> {
    if (trigger === 'broadcast') {
      if (this.nowMs() - this.lastFundsCheck < 10_000) return undefined;
      this.lastFundsCheck = this.nowMs();
    }
    let b: bigint;
    try {
      b = await withTimeout(this.o.chain.balance(), this.rpcTimeout, 'balance');
    } catch (e) {
      this.log.warn({ err: detail(String((e as Error).message)), trigger }, 'relayer balance check failed');
      return undefined;
    }
    const ctx = { balance: b.toString(), relayer: this.o.chain.address, trigger };
    if (this.o.alertBelow !== undefined && b < this.o.alertBelow) {
      this.log.error(ctx, 'RELAYER BALANCE LOW: below 1 MEC, top up now (keep >= 5 MEC)');
    } else if (this.o.keepAbove !== undefined && b < this.o.keepAbove) {
      this.log.warn(ctx, 'relayer float below the recommended 5 MEC');
    }
    return b;
  }

  /** Check the balance now and every `intervalMs` (unref'd timer). Returns a stop function. */
  startBalanceMonitor(intervalMs = 60_000): () => void {
    void this.checkBalance('boot');
    const t = setInterval(() => void this.checkBalance('timer'), intervalMs);
    t.unref?.();
    return () => clearInterval(t);
  }

  async status() {
    return {
      relayer_address: this.o.chain.address,
      balance_umec: (await withTimeout(this.o.chain.balance(), this.rpcTimeout, 'balance')).toString(),
      chain_id: this.o.chainId,
      contract: this.o.contract,
      queue: { pending: this.queue.pending, size: this.queue.size },
      limits: {
        min_amount_umec: this.minAmount.toString(),
        self_pay: !!this.o.allowSelfPay,
        budget: this.budget.limits,
      },
      stats: this.stats,
    };
  }
}
