import { describe, expect, it } from 'vitest';
import { defaultMinFee, feeFor, floorFee, minFeeFromEnv, parseGasPrice, withMinFee, type Fee } from '../src/fee';

describe('ME Hub fee floor', () => {
  it('defaults to 10000 umec on ME Hub and none elsewhere; PENTOS_MIN_FEE wins', () => {
    expect(defaultMinFee('mechain_400-1')).toBe(10_000n);
    expect(defaultMinFee('pentos-devnet-1')).toBe(0n);
    expect(minFeeFromEnv({})).toBe(10_000n);
    expect(minFeeFromEnv({ PENTOS_CHAIN_ID: 'pentos-devnet-1' })).toBe(0n);
    expect(minFeeFromEnv({ PENTOS_MIN_FEE: '25000' })).toBe(25_000n);
    expect(() => minFeeFromEnv({ PENTOS_MIN_FEE: '1.5' })).toThrow(/PENTOS_MIN_FEE/);
  });

  it('prices gas exactly and rounds up', () => {
    expect(parseGasPrice('0.02umec')).toEqual({ num: 2n, den: 100n, denom: 'umec' });
    expect(feeFor(1_000_001, '0.02umec', 0n).amount).toEqual([{ denom: 'umec', amount: '20001' }]);
  });

  it('raises a fee under the floor (the 9200 umec instantiate the Hub refused) and leaves others alone', () => {
    expect(feeFor(460_000, '0.02umec', 10_000n)).toEqual({ amount: [{ denom: 'umec', amount: '10000' }], gas: '460000' });
    const big: Fee = { amount: [{ denom: 'umec', amount: '464910' }], gas: '23245479' };
    expect(floorFee(big, 10_000n, 'umec')).toBe(big);
    expect(floorFee({ amount: [], gas: '1' }, 10_000n, 'umec').amount).toEqual([{ denom: 'umec', amount: '10000' }]);
  });

  it('wraps a client: auto, multiplier and explicit fees all reach the floor', async () => {
    const seen: Fee[] = [];
    const client = {
      simulate: async () => 200_000,
      signAndBroadcast: async (_s: string, _m: readonly unknown[], fee: number | 'auto' | Fee) => {
        seen.push(fee as Fee);
        return 'ok';
      },
    };
    withMinFee(client, { gasPrice: '0.02umec', minFee: 10_000n });
    await client.signAndBroadcast('me1x', [], 'auto');
    await client.signAndBroadcast('me1x', [], 1.5);
    await client.signAndBroadcast('me1x', [], { amount: [{ denom: 'umec', amount: '1' }], gas: '100' });
    await client.signAndBroadcast('me1x', [], 10); // 200000 x 10 x 0.02 = 40000, above the floor
    expect(seen.map((f) => f.amount[0]!.amount)).toEqual(['10000', '10000', '10000', '40000']);
    expect(seen.map((f) => f.gas)).toEqual(['280000', '300000', '100', '2000000']);
  });

  it('is a no-op with no floor', () => {
    const client = { simulate: async () => 1, signAndBroadcast: async () => 'ok' };
    const original = client.signAndBroadcast;
    withMinFee(client, { gasPrice: '0.02umec', minFee: 0n });
    expect(client.signAndBroadcast).toBe(original);
  });
});
