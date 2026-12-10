import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  bindPayload,
  bodyHashHex,
  canonicalPathAndQuery,
  didHash,
  fromBaseUnits,
  generateKey,
  leafHashHex,
  parseContractError,
  payPayload,
  PipeInFieldError,
  pubkeyFromPrivate,
  requestPayload,
  sha256Hex,
  signPayload,
  toBaseUnits,
  verifyPayload,
} from '../src/index';

const golden = JSON.parse(readFileSync(new URL('./golden.json', import.meta.url), 'utf8'));

describe('golden vectors (shared with cargo test)', () => {
  it('did hash', () => {
    expect(didHash(golden.did.did)).toBe(golden.did.did_hash);
  });

  it('leaves', () => {
    for (const v of golden.leaf) expect(leafHashHex(v.did_hash, v.units)).toBe(v.leaf);
  });

  it('body hashes', () => {
    for (const v of golden.body) expect(bodyHashHex(v.body)).toBe(v.sha256);
    expect(bodyHashHex(undefined)).toBe(bodyHashHex(''));
  });

  it.each(golden.signed as any[])('$kind payload, hash and signature', (v: any) => {
    const f = v.fields;
    const payload =
      v.kind === 'bind'
        ? bindPayload({ chainId: f.chain_id, contract: f.contract, owner: f.owner, didHash: f.did_hash, expiry: f.expiry })
        : v.kind === 'pay'
          ? payPayload({
              chainId: f.chain_id,
              contract: f.contract,
              agentPubkey: f.agent_pubkey,
              to: f.to,
              amount: f.amount,
              nonce: f.nonce,
              expiry: f.expiry,
            })
          : requestPayload({
              serviceId: f.service_id,
              method: f.method,
              pathAndQuery: f.path_and_query,
              bodySha256Hex: f.body_sha256,
              ts: f.ts,
              nonceHex: f.nonce_hex,
            });
    expect(payload).toBe(v.payload);
    expect(sha256Hex(payload)).toBe(v.sha256);
    expect(pubkeyFromPrivate(v.private_key)).toBe(v.pubkey);
    expect(signPayload(v.private_key, payload)).toBe(v.sig);
    expect(verifyPayload(v.pubkey, payload, v.sig)).toBe(true);
  });
});

describe('payload rules', () => {
  it('rejects pipes in any field', () => {
    expect(() =>
      bindPayload({ chainId: 'c', contract: 'me1x', owner: 'me1|y', didHash: 'ab', expiry: 1 }),
    ).toThrow(PipeInFieldError);
    expect(() =>
      requestPayload({ serviceId: 's', method: 'GET', pathAndQuery: '/a|b', bodySha256Hex: 'x', ts: 1, nonceHex: 'n' }),
    ).toThrow(PipeInFieldError);
  });

  it('uppercases the method and lowercases agent pubkeys', () => {
    const p = requestPayload({ serviceId: 's', method: 'get', pathAndQuery: '/', bodySha256Hex: 'x', ts: 1, nonceHex: 'n' });
    expect(p).toBe('pentos/req/v1|s|GET|/|x|1|n');
    const pay = payPayload({ chainId: 'c', contract: 'k', agentPubkey: '02AB', to: 't', amount: 5n, nonce: 1, expiry: 2 });
    expect(pay).toBe('pentos/pay/v1|c|k|02ab|t|5|1|2');
  });

  it('rejects non-integer amounts', () => {
    expect(() => payPayload({ chainId: 'c', contract: 'k', agentPubkey: '02', to: 't', amount: '0.01', nonce: 1, expiry: 2 })).toThrow(
      RangeError,
    );
  });

  it('rejects non-canonical amounts the contract would rebuild differently (Uint128::to_string)', () => {
    const pay = (amount: string | bigint) =>
      payPayload({ chainId: 'c', contract: 'k', agentPubkey: '02', to: 't', amount, nonce: 1, expiry: 2 });
    for (const bad of ['010000', '00', '+5', '-1', '', ' 5', '5 ', '1e3']) expect(() => pay(bad), bad).toThrow(/canonical/);
    expect(pay('0')).toBe('pentos/pay/v1|c|k|02|t|0|1|2');
    expect(pay('10000')).toBe('pentos/pay/v1|c|k|02|t|10000|1|2');
    expect(pay(10000n)).toBe('pentos/pay/v1|c|k|02|t|10000|1|2');
  });

  it('canonical path: a bare trailing "?" is dropped so URL.search ("") and raw targets ("/a?") agree', () => {
    const req = (pathAndQuery: string) =>
      requestPayload({ serviceId: 's', method: 'GET', pathAndQuery, bodySha256Hex: 'x', ts: 1, nonceHex: 'n' });
    expect(req('/a?')).toBe(req('/a'));
    expect(req('/a?')).toBe('pentos/req/v1|s|GET|/a|x|1|n');
    expect(canonicalPathAndQuery('/?')).toBe('/');
    // anything else is kept byte for byte
    expect(canonicalPathAndQuery('/a?x=1')).toBe('/a?x=1');
    expect(canonicalPathAndQuery('/a?x=')).toBe('/a?x=');
    expect(canonicalPathAndQuery('/a??')).toBe('/a??');
    expect(canonicalPathAndQuery('/a%3F')).toBe('/a%3F');
    // the SDK side: WHATWG URL reports an empty search as ''
    const u = new URL('http://svc.test/a?');
    expect(req(u.pathname + u.search)).toBe(req('/a?'));
  });

  it('signatures are 64-byte compact, low-S, and bind to the payload', () => {
    const { privateKeyHex, pubkeyHex } = generateKey();
    expect(pubkeyHex).toMatch(/^0[23][0-9a-f]{64}$/);
    const sig = signPayload(privateKeyHex, 'hello');
    expect(sig).toMatch(/^[0-9a-f]{128}$/);
    const s = BigInt('0x' + sig.slice(64));
    const halfN = BigInt('0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0');
    expect(s <= halfN).toBe(true);
    expect(verifyPayload(pubkeyHex, 'hello', sig)).toBe(true);
    expect(verifyPayload(pubkeyHex, 'hello!', sig)).toBe(false);
    expect(verifyPayload(pubkeyHex, 'hello', 'zz')).toBe(false);
  });
});

describe('units and errors', () => {
  it('converts display amounts with configurable decimals', () => {
    expect(toBaseUnits('0.01', 6)).toBe(10_000n);
    expect(toBaseUnits('0.01', 8)).toBe(1_000_000n);
    expect(toBaseUnits('2', 6)).toBe(2_000_000n);
    expect(fromBaseUnits(100_000n, 6)).toBe('0.1');
    expect(fromBaseUnits('5000000', 6)).toBe('5');
    expect(() => toBaseUnits('0.0000001', 6)).toThrow();
  });

  it('parses contract error names out of logs', () => {
    expect(parseContractError('failed to execute message; message index: 0: HumanCapExceeded: execute wasm contract failed')).toBe(
      'HumanCapExceeded',
    );
    expect(parseContractError('BadNonce: expected 2: execute wasm contract failed')).toBe('BadNonce');
    expect(parseContractError('out of gas')).toBeUndefined();
  });
});

describe('chainFromEnv decimals', () => {
  it('defaults to 8 on ME Hub and 6 elsewhere; an explicit value wins', async () => {
    const { chainFromEnv } = await import('../src/chain');
    expect(chainFromEnv({}).decimals).toBe(8);
    expect(chainFromEnv({ PENTOS_CHAIN_ID: 'pentos-devnet-1' }).decimals).toBe(6);
    expect(chainFromEnv({ PENTOS_CHAIN_ID: 'mechain_400-1', PENTOS_MEC_DECIMALS: '' }).decimals).toBe(8);
    expect(chainFromEnv({ PENTOS_MEC_DECIMALS: '6' }).decimals).toBe(6);
  });
});
