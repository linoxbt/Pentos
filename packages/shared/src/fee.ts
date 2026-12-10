/**
 * ME Hub's fee floor. Besides the node's minimum gas price (0.02umec), the Hub refuses any
 * tx whose fee is under a flat 10000 umec ("fee must greater than or equal 10000umec"),
 * checked on mechain_400-1. A small tx priced by gas alone (a PaySigned, a receipt, an
 * instantiate) lands under it, so every signer here goes through this floor.
 *
 * Kept free of cosmjs types: the client is duck-typed, so this works for
 * SigningCosmWasmClient and SigningStargateClient alike, in Node and the browser.
 */

export interface FeeCoin {
  denom: string;
  amount: string;
}

export interface Fee {
  readonly amount: readonly FeeCoin[];
  readonly gas: string;
  readonly granter?: string;
  readonly payer?: string;
}

type Env = Record<string, string | undefined>;

/** Default floor in base units: 10000 on ME Hub chain IDs, none elsewhere. */
export function defaultMinFee(chainId: string): bigint {
  return /^mechain_/.test(chainId) ? 10_000n : 0n;
}

/** PENTOS_MIN_FEE (base units), or the chain's default. */
export function minFeeFromEnv(env: Env, chainId = env.PENTOS_CHAIN_ID ?? 'mechain_400-1'): bigint {
  const raw = env.PENTOS_MIN_FEE;
  if (raw === undefined || raw === '') return defaultMinFee(chainId);
  if (!/^[0-9]{1,30}$/.test(raw)) throw new Error('PENTOS_MIN_FEE must be a base-unit integer');
  return BigInt(raw);
}

/** "0.02umec" -> { num: 2n, den: 100n, denom: "umec" } */
export function parseGasPrice(gasPrice: string): { num: bigint; den: bigint; denom: string } {
  const m = /^([0-9]+)(?:\.([0-9]+))?([a-zA-Z][a-zA-Z0-9/:._-]{1,127})$/.exec(gasPrice.trim());
  if (!m) throw new Error(`Invalid gas price "${gasPrice}"`);
  const frac = m[2] ?? '';
  return { num: BigInt(m[1]! + frac), den: 10n ** BigInt(frac.length), denom: m[3]! };
}

/** Raise the fee's coin in `denom` to at least `min` (adds the coin when missing). */
export function floorFee<F extends Fee>(fee: F, min: bigint, denom: string): F {
  if (min <= 0n) return fee;
  const has = fee.amount.find((c) => c.denom === denom);
  if (has && BigInt(has.amount) >= min) return fee;
  const amount = has
    ? fee.amount.map((c) => (c.denom === denom ? { denom, amount: min.toString() } : c))
    : [...fee.amount, { denom, amount: min.toString() }];
  return { ...fee, amount };
}

/** Fee for `gas` at `gasPrice` (rounded up), then floored. */
export function feeFor(gas: number, gasPrice: string, min: bigint): Fee {
  const p = parseGasPrice(gasPrice);
  const g = BigInt(Math.ceil(gas));
  const amount = (g * p.num + p.den - 1n) / p.den;
  return floorFee({ amount: [{ denom: p.denom, amount: amount.toString() }], gas: g.toString() }, min, p.denom);
}

type FeeArg = number | 'auto' | Fee;

interface SigningLike {
  simulate(signer: string, messages: readonly unknown[], memo: string | undefined): Promise<number>;
  signAndBroadcast(signer: string, messages: readonly unknown[], fee: FeeArg, memo?: string, ...rest: unknown[]): Promise<unknown>;
  signAndBroadcastSync?(signer: string, messages: readonly unknown[], fee: FeeArg, memo?: string, ...rest: unknown[]): Promise<unknown>;
  sign?(signer: string, messages: readonly unknown[], fee: Fee, memo: string, ...rest: unknown[]): Promise<unknown>;
}

/**
 * Make every tx this client sends pay at least `minFee`. 'auto' and multiplier fees are
 * simulated and priced here (same as cosmjs: 'auto' = x1.4), explicit fees are floored.
 * Upload, instantiate, execute and sendTokens all go through signAndBroadcast, so they
 * are covered. Returns the same client.
 */
export function withMinFee<C extends SigningLike>(client: C, o: { gasPrice: string; minFee: bigint }): C {
  if (o.minFee <= 0n) return client;
  const { denom } = parseGasPrice(o.gasPrice);
  const resolve = async (signer: string, msgs: readonly unknown[], fee: FeeArg, memo?: string): Promise<Fee> => {
    if (typeof fee === 'object') return floorFee(fee, o.minFee, denom);
    const mult = fee === 'auto' ? 1.4 : fee;
    const gas = await client.simulate(signer, msgs, memo);
    return feeFor(gas * mult, o.gasPrice, o.minFee);
  };
  const c = client as SigningLike;
  const sab = c.signAndBroadcast.bind(c);
  c.signAndBroadcast = async (signer, msgs, fee, memo, ...rest) => sab(signer, msgs, await resolve(signer, msgs, fee, memo), memo, ...rest);
  const sync = c.signAndBroadcastSync?.bind(c);
  if (sync) {
    c.signAndBroadcastSync = async (signer, msgs, fee, memo, ...rest) => sync(signer, msgs, await resolve(signer, msgs, fee, memo), memo, ...rest);
  }
  const sign = c.sign?.bind(c);
  if (sign) c.sign = (signer, msgs, fee, memo, ...rest) => sign(signer, msgs, floorFee(fee, o.minFee, denom), memo, ...rest);
  return client;
}
