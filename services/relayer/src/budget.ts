/**
 * Rolling-window gas budgets (audit S4). The relayer pays the fee for every
 * PaySigned it broadcasts, so without limits one bound human could drain it by
 * looping tiny payments from many agents. Budgets are kept per principal (the
 * human: did_hash, falling back to the owner address) and per agent key, as a
 * count of broadcast transactions and a sum of gas limits paid for.
 */

export interface BudgetLimits {
  /** rolling window length */
  windowMs: number;
  principalMaxTxs: number;
  principalMaxGas: number;
  agentMaxTxs: number;
  agentMaxGas: number;
}

export const DEFAULT_BUDGET: BudgetLimits = {
  windowMs: 3_600_000,
  // the 50-agent demo sends 50 pays from one human at once; leave room for retakes
  principalMaxTxs: 200,
  principalMaxGas: 60_000_000,
  agentMaxTxs: 60,
  agentMaxGas: 18_000_000,
};

interface Entry {
  t: number;
  gas: number;
}

export interface Reservation {
  release(): void;
}

export type BudgetRefusal = { scope: 'principal' | 'agent'; limit: 'txs' | 'gas'; retryAfterSecs: number };

class Window {
  private readonly entries = new Map<string, Entry[]>();
  constructor(private readonly windowMs: number) {}

  private live(key: string, now: number): Entry[] {
    const list = this.entries.get(key);
    if (!list) return [];
    const cutoff = now - this.windowMs;
    let i = 0;
    while (i < list.length && list[i]!.t <= cutoff) i++;
    if (i) list.splice(0, i);
    if (!list.length) this.entries.delete(key);
    return list;
  }

  usage(key: string, now: number): { txs: number; gas: number; oldest?: number } {
    const list = this.live(key, now);
    return { txs: list.length, gas: list.reduce((s, e) => s + e.gas, 0), oldest: list[0]?.t };
  }

  add(key: string, e: Entry): void {
    const list = this.entries.get(key) ?? [];
    list.push(e);
    this.entries.set(key, list);
  }

  remove(key: string, e: Entry): void {
    const list = this.entries.get(key);
    const i = list?.indexOf(e) ?? -1;
    if (list && i >= 0) list.splice(i, 1);
    if (list && !list.length) this.entries.delete(key);
  }
}

export class GasBudget {
  private readonly w: Window;
  constructor(
    readonly limits: BudgetLimits = DEFAULT_BUDGET,
    private readonly nowMs: () => number = Date.now,
  ) {
    this.w = new Window(limits.windowMs);
  }

  private retryAfter(oldest: number | undefined, now: number): number {
    return Math.max(1, Math.ceil(((oldest ?? now) + this.limits.windowMs - now) / 1000));
  }

  /** Would one more tx with `gas` fit? Pass gas 0 for the cheap pre-check before simulation. */
  check(principal: string, agent: string, gas: number): BudgetRefusal | null {
    const now = this.nowMs();
    const L = this.limits;
    const checks: Array<[BudgetRefusal['scope'], string, number, number]> = [
      ['principal', `p:${principal}`, L.principalMaxTxs, L.principalMaxGas],
      ['agent', `a:${agent}`, L.agentMaxTxs, L.agentMaxGas],
    ];
    for (const [scope, key, maxTxs, maxGas] of checks) {
      const u = this.w.usage(key, now);
      if (u.txs + 1 > maxTxs) return { scope, limit: 'txs', retryAfterSecs: this.retryAfter(u.oldest, now) };
      if (gas > 0 && u.gas + gas > maxGas) return { scope, limit: 'gas', retryAfterSecs: this.retryAfter(u.oldest, now) };
    }
    return null;
  }

  /** Check and record in one step, so concurrent agents of one human cannot overshoot. */
  reserve(principal: string, agent: string, gas: number): BudgetRefusal | Reservation {
    const refusal = this.check(principal, agent, gas);
    if (refusal) return refusal;
    const t = this.nowMs();
    const pe = { t, gas };
    const ae = { t, gas };
    this.w.add(`p:${principal}`, pe);
    this.w.add(`a:${agent}`, ae);
    return {
      release: () => {
        this.w.remove(`p:${principal}`, pe);
        this.w.remove(`a:${agent}`, ae);
      },
    };
  }

  usage(principal: string, agent: string) {
    const now = this.nowMs();
    return { principal: this.w.usage(`p:${principal}`, now), agent: this.w.usage(`a:${agent}`, now) };
  }
}
