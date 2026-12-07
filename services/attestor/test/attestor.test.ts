import { Writable } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { bindPayload, didHash, pubkeyFromPrivate, verifyPayload } from '@pentos/shared';
import { isValidAddress } from '../src/attest';
import { loadConfig, type AttestorConfig } from '../src/config';
import { RestMeIdSource, StubMeIdSource, type MeIdSource } from '../src/meid';
import { buildServer } from '../src/server';

const KEY = '0b'.repeat(32);
const CONTRACT = 'me1nc5tatafv6eyq7llkr2gv50ff9e22mnf70qgjlv737ktmt4eswrq56km49';
const ALICE = 'me1864pmsumqweswrd3esnfz94f82s0snaxmd8ej9';
const BOB = 'me1xg6xpwcgd73dn9ryyh0qnjte8zzfslzg8xls4q';
const SECRET_DID = 'did:me:0xsupersecretdid42';
const NOW_MS = 1_765_000_000_000;

function config(over: Partial<AttestorConfig> = {}): AttestorConfig {
  return {
    ...loadConfig({
      PENTOS_CHAIN_ID: 'mechain_400-1',
      PENTOS_CONTRACT: CONTRACT,
      PENTOS_REST: 'https://rest.example',
      ATTESTOR_PRIVATE_KEY: KEY,
    }),
    ...over,
  };
}

/** Fake DID REST endpoint with the response shapes the ME SDK handles. */
function fakeRest(table: Record<string, 'has' | 'none' | 'notfound' | 'error'>): typeof fetch {
  return (async (input: string | URL | Request) => {
    const url = new URL(String(input));
    const address = url.searchParams.get('address') ?? '';
    const mode = table[address] ?? 'notfound';
    const json = (status: number, body: unknown) =>
      new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    if (url.pathname !== '/metaearth/did/did') return json(404, { message: 'not implemented' });
    switch (mode) {
      case 'has':
        return json(200, { info: { did: SECRET_DID, address, status: 'active', kycLevel: 'advanced', sub_account: '' } });
      case 'none':
        return json(200, { info: null });
      case 'notfound':
        return json(500, { code: 2, message: 'rpc error: code = NotFound desc = DID not found' });
      case 'error':
        return json(503, { message: 'upstream down' });
    }
  }) as typeof fetch;
}

let app: FastifyInstance | undefined;
let logs: string[] = [];

async function start(meid: MeIdSource, over: Partial<AttestorConfig> = {}) {
  logs = [];
  const stream = new Writable({
    write(chunk, _enc, cb) {
      logs.push(chunk.toString());
      cb();
    },
  });
  app = await buildServer({ config: config(over), meid, logger: { level: 'info', stream }, now: () => NOW_MS });
  return app;
}

const attest = (a: FastifyInstance, address: unknown, ip = '10.0.0.1') =>
  a.inject({ method: 'POST', url: '/v1/attest', payload: { address }, remoteAddress: ip });

afterEach(async () => {
  await app?.close();
  app = undefined;
});

describe('address validation', () => {
  it('accepts me1 bech32 addresses only', () => {
    expect(isValidAddress(ALICE, 'me')).toBe(true);
    expect(isValidAddress(CONTRACT, 'me')).toBe(true);
    expect(isValidAddress(ALICE, 'cosmos')).toBe(false);
    expect(isValidAddress('me1notbech32', 'me')).toBe(false);
    expect(isValidAddress(ALICE.toUpperCase(), 'me')).toBe(false);
    expect(isValidAddress(ALICE.slice(0, -1) + 'x', 'me')).toBe(false);
  });
});

describe('POST /v1/attest', () => {
  it('signs a bind attestation the contract can verify', async () => {
    const a = await start(new RestMeIdSource('https://rest.example', fakeRest({ [ALICE]: 'has' })));
    const res = await attest(a, ALICE);
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.did_hash).toBe(didHash(SECRET_DID));
    expect(body.expiry).toBe(NOW_MS / 1000 + 604_800 - 300);
    expect(body.attestor_pubkey).toBe(pubkeyFromPrivate(KEY));
    expect(body.did_source).toBe('rest');
    expect(JSON.stringify(body)).not.toContain(SECRET_DID);
    const payload = bindPayload({ chainId: 'mechain_400-1', contract: CONTRACT, owner: ALICE, didHash: body.did_hash, expiry: body.expiry });
    expect(verifyPayload(body.attestor_pubkey, payload, body.sig)).toBe(true);
  });

  it('never logs the raw DID', async () => {
    const a = await start(new RestMeIdSource('https://rest.example', fakeRest({ [ALICE]: 'has' })));
    await attest(a, ALICE);
    const all = logs.join('');
    expect(all).toContain('attested');
    expect(all).toContain(didHash(SECRET_DID));
    expect(all).not.toContain(SECRET_DID);
  });

  it.each([
    ['info null', 'none'],
    ['DID not found error', 'notfound'],
  ] as const)('404 no_me_id when the DID module reports %s', async (_label, mode) => {
    const a = await start(new RestMeIdSource('https://rest.example', fakeRest({ [BOB]: mode })));
    const res = await attest(a, BOB);
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ reason: 'no_me_id', checked_address: BOB });
  });

  it('502 when the DID module fails (never signs on uncertainty)', async () => {
    const a = await start(new RestMeIdSource('https://rest.example', fakeRest({ [ALICE]: 'error' })));
    const res = await attest(a, ALICE);
    expect(res.statusCode).toBe(502);
    expect(res.json().reason).toBe('me_id_lookup_failed');
  });

  it('502 when the DID module is unreachable', async () => {
    const down = (async () => {
      throw new TypeError('fetch failed');
    }) as unknown as typeof fetch;
    const a = await start(new RestMeIdSource('https://rest.example', down));
    expect((await attest(a, ALICE)).statusCode).toBe(502);
  });

  it('400 on bad input', async () => {
    const a = await start(new StubMeIdSource());
    expect((await attest(a, 'cosmos1abc')).json().reason).toBe('invalid_address');
    expect((await attest(a, ALICE.replace('me1', 'xx1'))).statusCode).toBe(400);
    expect((await a.inject({ method: 'POST', url: '/v1/attest', payload: {} })).statusCode).toBe(400);
  });

  it('rate-limits 3 per minute per address', async () => {
    const a = await start(new StubMeIdSource());
    const codes = [];
    for (let i = 0; i < 4; i++) codes.push((await attest(a, ALICE, `10.0.1.${i}`)).statusCode);
    expect(codes).toEqual([200, 200, 200, 429]);
    expect((await attest(a, BOB, '10.0.2.1')).statusCode).toBe(200);
  });

  it('rate-limits 10 per minute per IP', async () => {
    const a = await start(new StubMeIdSource(), { rateLimit: { perIpPerMin: 10, perAddressPerMin: 100 } });
    const codes = [];
    for (let i = 0; i < 11; i++) codes.push((await attest(a, ALICE, '10.9.9.9')).statusCode);
    expect(codes.slice(0, 10).every((c) => c === 200)).toBe(true);
    expect(codes[10]).toBe(429);
    expect((await attest(a, ALICE, '10.9.9.10')).statusCode).toBe(200);
  });
});

describe('other endpoints', () => {
  it('serves pubkey and health', async () => {
    const a = await start(new StubMeIdSource());
    const pk = (await a.inject('/v1/pubkey')).json();
    expect(pk.attestor_pubkey).toBe(pubkeyFromPrivate(KEY));
    expect(Buffer.from(pk.attestor_pubkey_base64, 'base64').toString('hex')).toBe(pk.attestor_pubkey);
    const h = (await a.inject('/healthz')).json();
    expect(h).toEqual({ ok: true, chain_id: 'mechain_400-1', contract: CONTRACT, did_source: 'stub' });
  });
});

describe('config safety', () => {
  const base = { PENTOS_CONTRACT: CONTRACT, ATTESTOR_PRIVATE_KEY: KEY, PENTOS_REST: 'https://rest.example' };

  it('refuses the DID stub on ME networks', () => {
    expect(() => loadConfig({ ...base, PENTOS_CHAIN_ID: 'mechain_400-1', PENTOS_DID_SOURCE: 'stub' })).toThrow(/Refusing/);
    expect(loadConfig({ ...base, PENTOS_CHAIN_ID: 'pentos-devnet-1', PENTOS_DID_SOURCE: 'stub' }).didSource).toBe('stub');
  });

  it('defaults to the real DID module and validates the key and TTL', () => {
    expect(loadConfig(base).didSource).toBe('rest');
    expect(() => loadConfig({ ...base, ATTESTOR_PRIVATE_KEY: 'abc' })).toThrow();
    expect(() => loadConfig({ ...base, ATTESTOR_TTL_SECS: '700000' })).toThrow();
  });

  it('stub allowlist only verifies listed addresses', async () => {
    const stub = new StubMeIdSource(new Set([ALICE]));
    expect((await stub.getMeIdByAddress(ALICE)).hasMeId).toBe(true);
    expect((await stub.getMeIdByAddress(BOB)).hasMeId).toBe(false);
  });
});
