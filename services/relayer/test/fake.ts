import type { StdFee } from '@cosmjs/stargate';
import type { AgentPrincipal, PayChain, PaySignedMsg, TxOutcome, WaitHint } from '../src/chain';

const never = <T>() => new Promise<T>(() => {});

/**
 * A tiny in-memory chain that behaves like wasmd for PaySigned:
 * - simulate runs against committed state only (CheckTx does not execute wasm)
 * - broadcast_tx_sync checks the account sequence against the mempool
 * - sequence() returns the COMMITTED account sequence, which lags txs still in the
 *   mempool (as an account query on a real node does)
 * - blocks commit every `blockMs`, executing mempool txs in order; failures land
 *   with code != 0; txs whose sequence no longer fits are evicted (recheck)
 */
export class FakePayChain implements PayChain {
  readonly address = 'me1relayerxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx';
  nonces = new Map<string, number>();
  humanOf = new Map<string, string>();
  humanCap = new Map<string, bigint>();
  humanSpent = new Map<string, bigint>();
  vault = new Map<string, bigint>();
  seq = 0; // committed
  mempoolSeq = 0; // next expected by CheckTx
  mempool: Array<{ hash: string; msg: PaySignedMsg; fee: StdFee; seq: number; drop?: boolean }> = [];
  results = new Map<string, TxOutcome>();
  sent: Array<{ seq: number; hash: string; fee: StdFee }> = [];
  /** every sequence the relayer tried to broadcast with, accepted or not */
  attempts: number[] = [];
  height = 1;
  bal = 10_000_000n;
  down = false;
  /** sendSync never returns (a hung RPC) */
  hangSend = false;
  /** simulate never returns */
  hangSimulate = false;
  /** the next accepted tx is silently dropped from the mempool and never lands */
  dropNext = false;
  /** the next broadcast fails with this message, without using the sequence */
  failNextSend?: string;
  balanceCalls = 0;
  agentQueries = 0;
  private n = 0;
  private timer: ReturnType<typeof setInterval>;

  constructor(blockMs = 20) {
    this.timer = setInterval(() => this.commit(), blockMs);
  }
  stop() {
    clearInterval(this.timer);
  }

  addAgent(pk: string, human: string) {
    this.nonces.set(pk, 0);
    this.humanOf.set(pk, human);
  }

  private check(msg: PaySignedMsg): string | null {
    const p = msg.pay_signed;
    if (!this.nonces.has(p.agent_pubkey)) return 'AgentNotFound';
    if (p.nonce !== this.nonces.get(p.agent_pubkey)! + 1) return 'BadNonce';
    const h = this.humanOf.get(p.agent_pubkey)!;
    const amt = BigInt(p.amount);
    if ((this.humanSpent.get(h) ?? 0n) + amt > (this.humanCap.get(h) ?? 0n)) return 'HumanCapExceeded';
    if ((this.vault.get(h) ?? 0n) < amt) return 'InsufficientVault';
    return null;
  }

  simulations = 0;
  async simulate(msg: PaySignedMsg): Promise<number> {
    if (this.down) throw new Error('fetch failed: ECONNREFUSED');
    if (this.hangSimulate) return never();
    this.simulations++;
    const err = this.check(msg);
    if (err) throw new Error(`Query failed with (6): rpc error: code = Unknown desc = failed to execute message; message index: 0: ${err}: execute wasm contract failed`);
    return 150_000;
  }

  async agent(pk: string): Promise<AgentPrincipal> {
    if (this.down) throw new Error('fetch failed: ECONNREFUSED');
    this.agentQueries++;
    const human = this.humanOf.get(pk);
    if (!human) throw new Error('Query failed with (18): Generic error: AgentNotFound: query wasm contract failed');
    return { owner: human, did_hash: `did-${human}` };
  }

  /** committed sequence: lags the mempool */
  async sequence() {
    if (this.down) throw new Error('fetch failed: ECONNREFUSED');
    return this.seq;
  }

  async sendSync(msg: PaySignedMsg, fee: StdFee, sequence: number): Promise<string> {
    this.attempts.push(sequence);
    if (this.hangSend) return never();
    if (this.failNextSend) {
      const m = this.failNextSend;
      this.failNextSend = undefined;
      throw new Error(m);
    }
    if (sequence !== this.mempoolSeq) {
      throw new Error(`Broadcasting transaction failed with code 32 (codespace: sdk). Log: account sequence mismatch, expected ${this.mempoolSeq}, got ${sequence}: incorrect account sequence`);
    }
    const hash = (++this.n).toString(16).padStart(64, '0').toUpperCase();
    this.mempool.push({ hash, msg, fee, seq: sequence, drop: this.dropNext });
    this.dropNext = false;
    this.sent.push({ seq: sequence, hash, fee });
    this.mempoolSeq++;
    return hash;
  }

  /** a tx from the relayer account sent by someone else (e.g. a manual top-up) */
  externalTx() {
    this.mempoolSeq++;
    this.seq++;
  }

  commit() {
    if (!this.mempool.length) return;
    this.height++;
    for (const tx of this.mempool.splice(0)) {
      // dropped (or left behind by a dropped tx): evicted, never lands
      if (tx.drop || tx.seq !== this.seq) continue;
      const err = this.check(tx.msg);
      if (!err) {
        const p = tx.msg.pay_signed;
        const h = this.humanOf.get(p.agent_pubkey)!;
        this.nonces.set(p.agent_pubkey, p.nonce);
        this.humanSpent.set(h, (this.humanSpent.get(h) ?? 0n) + BigInt(p.amount));
        this.vault.set(h, this.vault.get(h)! - BigInt(p.amount));
      }
      this.seq++;
      this.results.set(tx.hash, {
        height: this.height,
        code: err ? 5 : 0,
        gasUsed: 140_000,
        log: err ? `failed to execute message; message index: 0: ${err}: execute wasm contract failed` : '',
      });
    }
    // after recheck, CheckTx expects the committed sequence again
    this.mempoolSeq = this.seq;
  }

  async waitTx(hash: string, timeoutMs: number, _hint?: WaitHint): Promise<TxOutcome | null> {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      const r = this.results.get(hash);
      if (r) return r;
      await new Promise((res) => setTimeout(res, 5));
    }
    return null;
  }

  async balance() {
    this.balanceCalls++;
    return this.bal;
  }
}
