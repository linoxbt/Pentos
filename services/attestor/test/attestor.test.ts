import { Writable } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { bindPayload, didHash, pubkeyFromPrivate, verifyPayload } from '@pentos/shared';
import { isValidAddress } from '../src/attest';
import { loadConfig, type AttestorConfig } from '../src/config';
import {
  MeIdUnexpectedResponse,
  parseMeIdResponse,
  RestMeIdSource,
  StubMeIdSource,
  subAccountForms,
  type MeIdSource,
} from '../src/meid';
import { buildServer } from '../src/server';

const KEY = '0b'.repeat(32);
const CONTRACT = 'me1nc5tatafv6eyq7llkr2gv50ff9e22mnf70qgjlv737ktmt4eswrq56km49';
const ALICE = 'me1864pmsumqweswrd3esnfz94f82s0snaxmd8ej9';
const ALICE_HEX = '0x3eaa1dc39b03b3070db1cc269116a93aa0f84fa6';
const BOB = 'me1xg6xpwcgd73dn9ryyh0qnjte8zzfslzg8xls4q';
const SECRET_DID = 'did:me:0xsupersecretdid42';
const NOW_MS = 1_765_000_000_000;

function config(over: Partial<AttestorConfig> = {}, env: Record<string, string> = {}): AttestorConfig {
  return {
    ...loadConfig({
      PENTOS_CHAIN_ID: 'mechain_400-1',
      PENTOS_CONTRACT: CONTRACT,
      PENTOS_REST: 'https://rest.example',
      ATTESTOR_PRIVATE_KEY: KEY,
      ...env,
    }),
    ...over,
  };
}

/** DidInfo as the Hub's gRPC-gateway serves it (proto metaearth.did.DidInfo). */
const didInfo = (address: string, over: Record<string, unknown> = {}) => ({
  did: SECRET_DID,
  address,
  pubkey: 'A1b2',
  status: 'DID_STATUS_ACTIVE',
  regionId: '',
  kycLevel: 'KYC_LEVEL_TWO',
  subAccount: '',
  ...over,
});

type Mode = 'has' | 'none' | 'empty' | 'notfound' | 'error' | 'inactive' | 'nostatus' | 'kyc1' | 'other' | 'weird' | 'html';

/** Fake DID REST endpoint with the response shapes the ME SDK handles. */
function fakeRest(table: Record<string, Mode>, subTable: Record<string, string> = {}, calls: string[] = []): typeof fetch {
  return (async (input: string | URL | Request) => {
    const url = new URL(String(input));
    calls.push(url.pathname + url.search);
    const json = (status: number, body: unknown) =>
      new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    if (url.pathname === '/metaearth/kyc/QuerySubAccountDidResponse') {
      const sub = url.searchParams.get('sub_account') ?? '';
      const main = subTable[sub];
      if (!main) return json(500, { code: 2, message: 'rpc error: code = NotFound desc = failed to get DID by sub-account' });
      return json(200, { info: { ...didInfo(main), sub_account: sub, subAccount: undefined } });
    }
    if (url.pathname !== '/metaearth/did/did') return json(404, { message: 'not implemented' });
    const address = url.searchParams.get('address') ?? '';
    switch (table[address] ?? 'notfound') {
      case 'has':
        return json(200, { info: didInfo(address) });
      case 'inactive':
        return json(200, { info: didInfo(address, { status: 'DID_STATUS_INACTIVE' }) });
      case 'nostatus':
        return json(200, { info: didInfo(address, { status: undefined }) });
      case 'kyc1':
        return json(200, { info: didInfo(address, { kycLevel: 1 }) });
      case 'other':
        return json(200, { info: didInfo(BOB) });
      case 'weird':
        return json(200, { result: { did: SECRET_DID } });
      case 'html':
        return new Response('<html>gateway</html>', { status: 200 });
      case 'none':
        return json(200, { info: null });
      case 'empty':
        return json(200, {});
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

const rest = (table: Record<string, Mode>, sub?: Record<string, string>, calls?: string[]) =>
  new RestMeIdSource('https://rest.example', fakeRest(table, sub, calls));

const attest = (a: FastifyInstance, address: unknown, ip = '10.0.0.1', headers: Record<string, string> = {}) =>
  a.inject({ method: 'POST', url: '/v1/attest', payload: { address }, remoteAddress: ip, headers });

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

describe('DID response parser (audit M2: tolerant of documented shapes, strict otherwise)', () => {
  it('accepts the documented shapes', () => {
    const camel = parseMeIdResponse({ info: didInfo(ALICE) });
    expect(camel).toEqual({
      hasMeId: true,
      info: { did: SECRET_DID, address: ALICE, pubkey: 'A1b2', status: 'DID_STATUS_ACTIVE', kycLevel: 2, regionId: '', subAccount: '' },
    });
    // snake_case, numeric enums
    const snake = parseMeIdResponse({ info: { did: 'd', address: ALICE, status: 1, kyc_level: 3, sub_account: ALICE_HEX, region_id: 'r' } });
    expect(snake.info).toMatchObject({ status: 'DID_STATUS_ACTIVE', kycLevel: 3, subAccount: ALICE_HEX, regionId: 'r' });
    // proto3 defaults omitted: no status = INACTIVE, no kycLevel = NONE
    expect(parseMeIdResponse({ info: { did: 'd', address: ALICE } }).info).toMatchObject({ status: 'DID_STATUS_INACTIVE', kycLevel: 0 });
    // the SDK's normalised shape
    expect(parseMeIdResponse({ hasMeId: true, info: didInfo(ALICE) }).hasMeId).toBe(true);
    expect(parseMeIdResponse({ hasMeId: false, info: null })).toEqual({ hasMeId: false, info: null });
  });

  it('treats null / empty info as no ME ID', () => {
    for (const body of [{ info: null }, {}, { info: { did: '' } }, { info: {} }]) {
      expect(parseMeIdResponse(body)).toEqual({ hasMeId: false, info: null });
    }
  });

  it.each([
    ['a non-object', 'hello'],
    ['null', null],
    ['an array', [{ info: null }]],
    ['an unknown wrapper', { result: { info: didInfo(ALICE) } }],
    ['an error object served with 200', { code: 5, message: 'internal' }],
    ['info as a string', { info: 'did:me:x' }],
    ['did as a number', { info: { did: 42 } }],
    ['an unknown kycLevel', { info: didInfo(ALICE, { kycLevel: 'KYC_LEVEL_ELEVEN' }) }],
    ['status as an object', { info: didInfo(ALICE, { status: { v: 1 } }) }],
    ['hasMeId without info', { hasMeId: true, info: null }],
  ])('rejects %s', (_label, body) => {
    expect(() => parseMeIdResponse(body)).toThrow(MeIdUnexpectedResponse);
  });

  it('derives the 0x sub-account form of a 20-byte address', () => {
    expect(subAccountForms(ALICE)).toEqual([ALICE, ALICE_HEX]);
    expect(subAccountForms(CONTRACT)).toEqual([CONTRACT]);
  });
});

describe('POST /v1/attest', () => {
  it('signs a bind attestation the contract can verify', async () => {
    const a = await start(rest({ [ALICE]: 'has' }));
    const res = await attest(a, ALICE);
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.did_hash).toBe(didHash(SECRET_DID));
    expect(body.expiry).toBe(NOW_MS / 1000 + 604_800 - 300);
    expect(body.attestor_pubkey).toBe(pubkeyFromPrivate(KEY));
    expect(body.did_source).toBe('rest');
    expect(body.me_id_via).toBe('address');
    expect(JSON.stringify(body)).not.toContain(SECRET_DID);
    const payload = bindPayload({ chainId: 'mechain_400-1', contract: CONTRACT, owner: ALICE, didHash: body.did_hash, expiry: body.expiry });
    expect(verifyPayload(body.attestor_pubkey, payload, body.sig)).toBe(true);
  });

  it('never logs the raw DID', async () => {
    const a = await start(rest({ [ALICE]: 'has' }));
    await attest(a, ALICE);
    const all = logs.join('');
    expect(all).toContain('attested');
    expect(all).toContain(didHash(SECRET_DID));
    expect(all).not.toContain(SECRET_DID);
  });

  it.each([
    ['info null', 'none'],
    ['an empty object', 'empty'],
    ['DID not found error', 'notfound'],
  ] as const)('404 no_me_id when the DID module reports %s', async (_label, mode) => {
    const a = await start(rest({ [BOB]: mode }));
    const res = await attest(a, BOB);
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ reason: 'no_me_id', checked_address: BOB });
  });

  it('502 when the DID module fails (never signs on uncertainty)', async () => {
    const a = await start(rest({ [ALICE]: 'error' }));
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

  it.each([['weird'], ['html']] as const)('502 meid_unexpected_response on an unknown response shape (%s)', async (mode) => {
    const a = await start(rest({ [ALICE]: mode }));
    const res = await attest(a, ALICE);
    expect(res.statusCode).toBe(502);
    expect(res.json()).toMatchObject({ reason: 'meid_unexpected_response' });
    expect(logs.join('')).not.toContain(SECRET_DID);
  });

  it('400 on bad input', async () => {
    const a = await start(new StubMeIdSource());
    expect((await attest(a, 'cosmos1abc')).json().reason).toBe('invalid_address');
    expect((await attest(a, ALICE.replace('me1', 'xx1'))).statusCode).toBe(400);
    expect((await a.inject({ method: 'POST', url: '/v1/attest', payload: {} })).statusCode).toBe(400);
  });
});

describe('ME ID status, KYC level and address binding (audit S6)', () => {
  it('403 me_id_inactive for an inactive DID, and when the status is missing (proto default INACTIVE)', async () => {
    const a = await start(rest({ [ALICE]: 'inactive', [BOB]: 'nostatus' }));
    const res = await attest(a, ALICE);
    expect(res.statusCode).toBe(403);
    expect(res.json()).toEqual({ reason: 'me_id_inactive', checked_address: ALICE, did_status: 'DID_STATUS_INACTIVE' });
    expect((await attest(a, BOB)).json().reason).toBe('me_id_inactive');
  });

  it('allowed statuses are configurable', async () => {
    const a = await start(rest({ [ALICE]: 'inactive' }), config({}, { ATTESTOR_ALLOWED_DID_STATUSES: 'active,inactive' }));
    expect((await attest(a, ALICE)).statusCode).toBe(200);
  });

  it('403 me_id_kyc_insufficient below ATTESTOR_MIN_KYC_LEVEL (default 0 = any ME ID)', async () => {
    const strict = await start(rest({ [ALICE]: 'kyc1' }), config({}, { ATTESTOR_MIN_KYC_LEVEL: 'KYC_LEVEL_TWO' }));
    const res = await attest(strict, ALICE);
    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ reason: 'me_id_kyc_insufficient', kyc_level: 1, min_kyc_level: 2 });
    await strict.close();
    const lax = await start(rest({ [ALICE]: 'kyc1' }));
    expect((await attest(lax, ALICE)).statusCode).toBe(200);
  });

  it('502 meid_address_mismatch when the DID module answers for another address', async () => {
    const a = await start(rest({ [ALICE]: 'other' }));
    const res = await attest(a, ALICE);
    expect(res.statusCode).toBe(502);
    expect(res.json().reason).toBe('meid_address_mismatch');
  });
});

describe('sub-account fallback (spec 7.2)', () => {
  it('an ETH-derived sub-account bound to an ME ID can bind; the attestation is for the queried address', async () => {
    const calls: string[] = [];
    const a = await start(rest({}, { [ALICE_HEX]: BOB }, calls));
    const res = await attest(a, ALICE);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ address: ALICE, did_hash: didHash(SECRET_DID), me_id_via: 'sub_account' });
    expect(calls).toEqual([
      `/metaearth/did/did?address=${ALICE}`,
      `/metaearth/kyc/QuerySubAccountDidResponse?sub_account=${ALICE}`,
      `/metaearth/kyc/QuerySubAccountDidResponse?sub_account=${ALICE_HEX}`,
    ]);
  });

  it('can be turned off', async () => {
    const a = await start(rest({}, { [ALICE_HEX]: BOB }), config({}, { ATTESTOR_SUBACCOUNT_LOOKUP: '0' }));
    expect((await attest(a, ALICE)).statusCode).toBe(404);
  });
});

describe('rate limits (audit S7)', () => {
  it('3 per minute per (IP, address): a third party cannot lock a victim out', async () => {
    const a = await start(new StubMeIdSource());
    const codes = [];
    for (let i = 0; i < 4; i++) codes.push((await attest(a, ALICE, '10.0.1.1')).statusCode);
    expect(codes).toEqual([200, 200, 200, 429]);
    // the victim, from their own IP, is unaffected
    expect((await attest(a, ALICE, '10.0.7.7')).statusCode).toBe(200);
    expect((await attest(a, BOB, '10.0.1.1')).statusCode).toBe(200);
  });

  it('10 per minute per IP, and X-Forwarded-For cannot be spoofed to dodge it by default', async () => {
    const a = await start(new StubMeIdSource(), { rateLimit: { perIpPerMin: 10, perAddressPerMin: 100 } });
    const codes = [];
    for (let i = 0; i < 11; i++) codes.push((await attest(a, ALICE, '10.9.9.9', { 'x-forwarded-for': `1.2.3.${i}` })).statusCode);
    expect(codes.slice(0, 10).every((c) => c === 200)).toBe(true);
    expect(codes[10]).toBe(429);
    expect((await attest(a, ALICE, '10.9.9.10')).statusCode).toBe(200);
  });

  it('with ATTESTOR_TRUST_PROXY=1, the client IP comes from one proxy hop', async () => {
    const a = await start(new StubMeIdSource(), { rateLimit: { perIpPerMin: 2, perAddressPerMin: 100 }, trustProxy: 1 });
    const codes = [];
    for (let i = 0; i < 4; i++) codes.push((await attest(a, ALICE, '10.0.0.254', { 'x-forwarded-for': `1.2.3.${i}` })).statusCode);
    expect(codes).toEqual([200, 200, 200, 200]);
    // a client-supplied extra hop is not trusted: the proxy-appended one counts
    const same = [];
    for (let i = 0; i < 3; i++) same.push((await attest(a, ALICE, '10.0.0.254', { 'x-forwarded-for': `6.6.6.${i}, 9.9.9.9` })).statusCode);
    expect(same).toEqual([200, 200, 429]);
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

  it('refuses the DID stub on ME networks, and without the explicit PENTOS_DID_STUB=1 flag', () => {
    expect(() => loadConfig({ ...base, PENTOS_CHAIN_ID: 'mechain_400-1', PENTOS_DID_SOURCE: 'stub', PENTOS_DID_STUB: '1' })).toThrow(/Refusing/);
    expect(() => loadConfig({ ...base, PENTOS_CHAIN_ID: 'pentos-devnet-1', PENTOS_DID_SOURCE: 'stub' })).toThrow(/PENTOS_DID_STUB=1/);
    expect(() => loadConfig({ ...base, PENTOS_CHAIN_ID: 'pentos-devnet-1', PENTOS_DID_SOURCE: 'stub', PENTOS_DID_STUB: 'true' })).toThrow(/PENTOS_DID_STUB=1/);
    expect(loadConfig({ ...base, PENTOS_CHAIN_ID: 'pentos-devnet-1', PENTOS_DID_SOURCE: 'stub', PENTOS_DID_STUB: '1' }).didSource).toBe('stub');
  });

  it('defaults to the real DID module and validates the key and TTL', () => {
    expect(loadConfig(base).didSource).toBe('rest');
    expect(() => loadConfig({ ...base, ATTESTOR_PRIVATE_KEY: 'abc' })).toThrow();
    expect(() => loadConfig({ ...base, ATTESTOR_TTL_SECS: '700000' })).toThrow();
  });

  it('rejects non-numeric ports and rate limits instead of running with NaN', () => {
    expect(() => loadConfig({ ...base, PORT: 'abc' })).toThrow(/PORT/);
    expect(() => loadConfig({ ...base, PORT: '70000' })).toThrow(/PORT/);
    expect(() => loadConfig({ ...base, ATTESTOR_RATE_IP: 'ten' })).toThrow(/ATTESTOR_RATE_IP/);
    expect(() => loadConfig({ ...base, ATTESTOR_RATE_ADDRESS: '0' })).toThrow(/ATTESTOR_RATE_ADDRESS/);
    expect(loadConfig({ ...base, PORT: '9000', ATTESTOR_RATE_IP: '20' })).toMatchObject({ port: 9000, rateLimit: { perIpPerMin: 20 } });
  });

  it('policy defaults: active DIDs only, no minimum KYC level, sub-account lookup on, no proxy trust', () => {
    const c = loadConfig(base);
    expect([...c.policy.allowedStatuses]).toEqual(['DID_STATUS_ACTIVE']);
    expect(c.policy.minKycLevel).toBe(0);
    expect(c.subAccountLookup).toBe(true);
    expect(c.trustProxy).toBe(0);
    expect(loadConfig({ ...base, ATTESTOR_MIN_KYC_LEVEL: '3' }).policy.minKycLevel).toBe(3);
    expect(() => loadConfig({ ...base, ATTESTOR_MIN_KYC_LEVEL: 'advanced' })).toThrow(/MIN_KYC/);
    expect(() => loadConfig({ ...base, ATTESTOR_MIN_KYC_LEVEL: '9' })).toThrow(/MIN_KYC/);
    expect(loadConfig({ ...base, ATTESTOR_TRUST_PROXY: '2' }).trustProxy).toBe(2);
  });

  it('requires explicit CORS origins in production, allows a deliberate "*"', () => {
    expect(() => loadConfig({ ...base, NODE_ENV: 'production' })).toThrow(/ATTESTOR_CORS_ORIGINS/);
    expect(loadConfig({ ...base, NODE_ENV: 'production', ATTESTOR_CORS_ORIGINS: '*' }).corsOrigins).toBe(true);
    expect(loadConfig({ ...base, NODE_ENV: 'production', ATTESTOR_CORS_ORIGINS: 'https://pentos.app' }).corsOrigins).toEqual(['https://pentos.app']);
  });

  it('stub allowlist only verifies listed addresses', async () => {
    const stub = new StubMeIdSource(new Set([ALICE]));
    expect((await stub.getMeIdByAddress(ALICE)).hasMeId).toBe(true);
    expect((await stub.getMeIdByAddress(BOB)).hasMeId).toBe(false);
  });
});

describe('live ME Hub testnet responses (mechain_400-1, recorded 2026-12-10)', () => {
  // Exact bodies from GET /metaearth/did/did on https://beta-hub-1317.explorer-testnet.me
  const HOLDER = 'me1h2kll3avveklq9fra6kd9v72vmm59835502j6r';
  const NON_HOLDER = 'me19tzu5usn9jvywzzjnfe39qyh5x379tdae8me4u';
  const LIVE_HOLDER_BODY = {
    info: {
      did: '2612102211265',
      address: HOLDER,
      pubkey: '',
      status: 'DID_STATUS_ACTIVE',
      regionId: 'me_earth',
      kycLevel: 'KYC_LEVEL_ONE',
      sub_account: '',
    },
  };
  const LIVE_NOT_FOUND = { code: 2, message: 'codespace did code 111: DID not found', details: [] };
  const liveFetch: typeof fetch = async (input) => {
    const address = new URL(String(input)).searchParams.get('address');
    return address === HOLDER
      ? new Response(JSON.stringify(LIVE_HOLDER_BODY), { status: 200 })
      : new Response(JSON.stringify(LIVE_NOT_FOUND), { status: 500 });
  };

  it('parses a real holder: active, KYC level 1, snake_case sub_account', () => {
    expect(parseMeIdResponse(LIVE_HOLDER_BODY)).toMatchObject({
      hasMeId: true,
      info: { did: '2612102211265', address: HOLDER, status: 'DID_STATUS_ACTIVE', kycLevel: 1 },
    });
  });

  it('treats the module\'s HTTP 500 "DID not found" as no ME ID, not an outage', async () => {
    const src = new RestMeIdSource('https://beta-hub-1317.explorer-testnet.me', liveFetch);
    expect((await src.getMeIdByAddress(HOLDER)).hasMeId).toBe(true);
    expect(await src.getMeIdByAddress(NON_HOLDER)).toEqual({ hasMeId: false, info: null });
  });
});
