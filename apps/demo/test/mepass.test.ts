import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BridgeError,
  bridgeChannel,
  explainBridgeError,
  getUserInfo,
  hashFromTxnData,
  newMethodId,
  openBridge,
  sendAuthSign,
  type BridgeWin,
} from '../lib/mepass-bridge';
import { mePassSigner } from '../lib/mepass-signer';
import { detectProviders } from '../lib/providers';
import { explainTxError } from '../lib/chain';

const HASH = 'A'.repeat(64);

/** A fake ME Pass container: records what the page sends, lets the test answer through MeConnect. */
function container(channel: 'flutter' | 'webkit' | 'android' = 'flutter') {
  const sent: Array<{ method: string; params: Record<string, unknown> }> = [];
  const w: BridgeWin = { location: { pathname: '/console' } };
  const take = (payload: string) => {
    sent.push(JSON.parse(payload));
  };
  if (channel === 'flutter') w.flutter_inappwebview = { callHandler: (name: string, payload: string) => (expect(name).toBe('jsToApp'), take(payload), Promise.resolve()) };
  if (channel === 'webkit') w.webkit = { messageHandlers: { jsToApp: { postMessage: take } } };
  if (channel === 'android') w.JSBright = { postMessage: take };
  const reply = (method: string, params: Record<string, unknown>) => w.MeConnect!({ method, params });
  const last = () => sent[sent.length - 1]!;
  return { w, sent, reply, last };
}

afterEach(() => vi.useRealTimers());

describe('ME Pass bridge: container detection', () => {
  it('finds each documented channel, in the documented order', () => {
    expect(bridgeChannel({})).toBeNull();
    expect(bridgeChannel(container('flutter').w)).toBe('flutter');
    expect(bridgeChannel(container('webkit').w)).toBe('webkit');
    expect(bridgeChannel(container('android').w)).toBe('JSBright');
    expect(bridgeChannel({ jsToApp: { postMessage() {} }, MyKotlinObject: { postMessage() {} } })).toBe('jsToApp');
    const both = container('flutter').w;
    both.webkit = { messageHandlers: { jsToApp: { postMessage() {} } } };
    expect(bridgeChannel(both)).toBe('flutter');
  });

  it('refuses to open outside the app', () => {
    expect(() => openBridge({})).toThrow(BridgeError);
    try {
      openBridge({});
    } catch (e) {
      expect((e as BridgeError).kind).toBe('unsupported');
      expect(explainBridgeError(e)).toMatch(/inside the ME Pass app/);
    }
  });

  it('lists the bridge as ME Pass, ahead of and instead of an in-app window.keplr', () => {
    const keplr = { enable: async () => {}, getOfflineSigner: () => ({}) };
    const { w } = container();
    const found = detectProviders({ ...w, keplr, navigator: { userAgent: 'Mozilla MEPass/3.1' } } as never);
    expect(found).toEqual([{ via: 'bridge', id: 'mepass', name: 'ME Pass', channel: 'flutter' }]);
    // a desktop Keplr is unaffected
    expect(detectProviders({ keplr } as never).map((p) => [p.via, p.id])).toEqual([['injected', 'keplr']]);
  });
});

describe('ME Pass bridge: calls and replies', () => {
  it('sends {method, params:{method, methodId}} and resolves with the matching reply only', async () => {
    const c = container('webkit');
    const b = openBridge(c.w);
    const p1 = b.call('getUserInfo');
    const p2 = b.call('getUserInfo');
    const [a, bb] = c.sent;
    expect(a!.method).toBe('getUserInfo');
    expect(a!.params.method).toBe('getUserInfo');
    expect(a!.params.methodId).toMatch(/^\/console\d{20}$/);
    expect(a!.params.methodId).not.toBe(bb!.params.methodId);
    c.reply('getUserInfo', { methodId: 'someone-else', result: true, address: 'x' }); // ignored
    c.reply('openLink', { methodId: a!.params.methodId, result: true }); // wrong method: ignored
    c.reply('getUserInfo', { methodId: bb!.params.methodId, result: true, address: 'second' });
    c.reply('getUserInfo', { methodId: a!.params.methodId, result: true, address: 'first' });
    expect((await p1).address).toBe('first');
    expect((await p2).address).toBe('second');
  });

  it('accepts a JSON-string reply and a reply without methodId when only one call waits', async () => {
    const c = container();
    const b = openBridge(c.w);
    const p = b.call('getUserInfo');
    c.w.MeConnect!(JSON.stringify({ method: 'getUserInfo', params: { result: true, address: 'me1abc' } }));
    expect((await p).address).toBe('me1abc');
  });

  it('times out when the app never answers, and keeps an earlier MeConnect handler working', async () => {
    vi.useFakeTimers();
    const seen: unknown[] = [];
    const c = container();
    c.w.MeConnect = (m) => seen.push(m);
    const b = openBridge(c.w);
    const p = b.call('getUserInfo', {}, 4000);
    const caught = p.catch((e: BridgeError) => e);
    vi.advanceTimersByTime(4001);
    const e = await caught;
    expect(e).toBeInstanceOf(BridgeError);
    expect((e as BridgeError).kind).toBe('timeout');
    c.w.MeConnect!({ type: 'MeShare' });
    expect(seen).toEqual([{ type: 'MeShare' }]);
    b.close();
    c.w.MeConnect!({ type: 'again' });
    expect(seen).toHaveLength(2); // restored the original handler
  });

  it('fails fast when the flutter channel rejects', async () => {
    const w: BridgeWin = { flutter_inappwebview: { callHandler: () => Promise.reject(new Error('no handler')) } };
    await expect(openBridge(w).call('getUserInfo')).rejects.toMatchObject({ kind: 'failed' });
  });

  it('methodIds are unique within one millisecond', () => {
    const now = new Date(2026, 11, 11, 9, 5, 7, 42);
    const a = newMethodId('/x', now);
    const b = newMethodId('/x', now);
    expect(a.startsWith('/x20261211090507042')).toBe(true);
    expect(a).not.toBe(b);
  });
});

describe('ME Pass bridge: getUserInfo and sendAuthSign', () => {
  it('reads the address (top level or under data) and drops the session token', async () => {
    const c = container();
    const b = openBridge(c.w);
    const p = getUserInfo(b, 'me');
    c.reply('getUserInfo', { methodId: c.last().params.methodId, result: true, token: 'secret', way: 'IOS', data: { address: 'me1xyz', authStatus: 'ADVANCED_AUTH' } });
    const u = await p;
    expect(u).toEqual({ address: 'me1xyz', authStatus: 'ADVANCED_AUTH', platform: 'IOS', lang: undefined });
    expect(JSON.stringify(u)).not.toContain('secret');
  });

  it('rejects a missing or foreign address', async () => {
    const c = container();
    const b = openBridge(c.w);
    const p1 = getUserInfo(b, 'me');
    c.reply('getUserInfo', { methodId: c.last().params.methodId, result: true });
    await expect(p1).rejects.toThrow(/no address/);
    const p2 = getUserInfo(b, 'me');
    c.reply('getUserInfo', { methodId: c.last().params.methodId, result: true, address: 'cosmos1abc' });
    await expect(p2).rejects.toThrow(/Expected a me1/);
  });

  it('asks for MsgExecuteContract with smallest-unit funds and returns the hash', async () => {
    const c = container();
    const b = openBridge(c.w);
    const p = sendAuthSign(b, { contract: 'me1contract', msg: { deposit: {} }, funds: [{ denom: 'umec', amount: '20000000' }] });
    expect(c.last()).toEqual({
      method: 'sendAuthSign',
      params: { type: 'MsgExecuteContract', contract: 'me1contract', msg: { deposit: {} }, funds: [{ denom: 'umec', amount: '20000000' }], method: 'sendAuthSign', methodId: c.last().params.methodId },
    });
    c.reply('sendAuthSign', { methodId: c.last().params.methodId, authSignResult: 'SUCCESS', txnData: HASH.toLowerCase() });
    expect(await p).toEqual({ txHash: HASH, txnData: HASH.toLowerCase() });
  });

  it('omits funds when there are none, and reports a declined signature as cancelled', async () => {
    const c = container();
    const b = openBridge(c.w);
    const p = sendAuthSign(b, { contract: 'me1c', msg: { revoke_all: {} } });
    expect('funds' in c.last().params).toBe(false);
    c.reply('sendAuthSign', { methodId: c.last().params.methodId, authSignResult: 'FAIL', message: 'User cancelled' });
    const e = (await p.catch((x: unknown) => x)) as BridgeError;
    expect(e.kind).toBe('cancelled');
    expect(explainTxError(e).message).toBe('You declined in ME Pass');
  });

  it('a FAIL that is not a cancel keeps the app message', async () => {
    const c = container();
    const b = openBridge(c.w);
    const p = sendAuthSign(b, { contract: 'me1c', msg: {} });
    c.reply('sendAuthSign', { methodId: c.last().params.methodId, authSignResult: 'FAIL', code: 'NO_PERMISSION', message: 'Signing not enabled for this app' });
    await expect(p).rejects.toMatchObject({ kind: 'failed', code: 'NO_PERMISSION', message: 'Signing not enabled for this app' });
  });

  it('finds the hash in the shapes txnData may take', () => {
    expect(hashFromTxnData(HASH)).toBe(HASH);
    expect(hashFromTxnData(`0x${HASH.toLowerCase()}`)).toBe(HASH);
    expect(hashFromTxnData(JSON.stringify({ txhash: HASH }))).toBe(HASH);
    expect(hashFromTxnData({ tx_response: { txhash: HASH } })).toBe(HASH);
    expect(hashFromTxnData('CpYBCpMBCiQvY29zbXdhc20u')).toBeNull(); // signed bytes, not a hash
    expect(hashFromTxnData(undefined)).toBeNull();
  });
});

describe('ME Pass signer', () => {
  const setup = (txs: Array<{ code: number; height: number; rawLog?: string } | null>) => {
    const c = container();
    const b = openBridge(c.w);
    const getTx = vi.fn(async () => txs.shift() ?? null);
    const signer = mePassSigner(b, 'me1owner', { lookup: async () => ({ getTx }), sleep: async () => {}, confirmMs: 10_000, pollMs: 1 });
    // answer every sendAuthSign as soon as it is posted
    const answer = (params: Record<string, unknown>) =>
      queueMicrotask(() => c.reply('sendAuthSign', { methodId: c.last().params.methodId, ...params }));
    return { c, signer, getTx, answer };
  };

  it('waits for the tx on chain and returns its height', async () => {
    const { signer, getTx, answer } = setup([null, null, { code: 0, height: 4242 }]);
    answer({ authSignResult: 'SUCCESS', txnData: HASH });
    expect(await signer.execute('me1owner', 'me1contract', { revoke_all: {} } as never, 1.5, 'memo')).toEqual({ transactionHash: HASH, height: 4242 });
    expect(getTx).toHaveBeenCalledTimes(3);
  });

  it('turns a failed tx into the contract error the console already explains', async () => {
    const { signer, answer } = setup([{ code: 5, height: 9, rawLog: 'failed to execute message; message index: 0: NotBound: execute wasm contract failed' }]);
    answer({ authSignResult: 'SUCCESS', txnData: HASH });
    const e = await signer.execute('me1owner', 'me1c', {} as never, 1.5, '').catch((x: Error) => x);
    expect(explainTxError(e).contractError).toBe('NotBound');
  });

  it('refuses to sign for another address', async () => {
    const { signer } = setup([]);
    await expect(signer.execute('me1someoneelse', 'me1c', {} as never, 1.5, '')).rejects.toThrow(/signed in as me1owner/);
  });

  it('trusts a success without a recognisable hash and does not poll', async () => {
    const { signer, getTx, answer } = setup([]);
    answer({ authSignResult: 'SUCCESS', txnData: 'CpYBCpMB' });
    expect(await signer.execute('me1owner', 'me1c', {} as never, 1.5, '')).toEqual({ transactionHash: '', height: 0 });
    expect(getTx).not.toHaveBeenCalled();
  });
});
