import { describe, expect, it } from 'vitest';
import { inspect } from 'node:util';
import { PENTOS_HEADERS, bodyHashHex, requestPayload, verifyPayload } from '@pentos/shared';
import { PentosAgent, PentosError, throwIfPentosError } from '../src/index';

const SK = '11'.repeat(32);

describe('PentosAgent', () => {
  it('generate / fromKey derive the same compressed pubkey', () => {
    const { agent, privateKeyHex, pubkeyHex } = PentosAgent.generate();
    expect(pubkeyHex).toMatch(/^0[23][0-9a-f]{64}$/);
    expect(agent.pubkeyHex).toBe(pubkeyHex);
    expect(PentosAgent.fromKey(privateKeyHex).pubkeyHex).toBe(pubkeyHex);
    expect(() => PentosAgent.fromKey('xyz')).toThrow(/32 bytes/);
  });

  it('never exposes the private key through JSON, inspect or enumeration', () => {
    const a = PentosAgent.fromKey(SK);
    expect(JSON.stringify(a)).not.toContain(SK);
    expect(inspect(a, { showHidden: true, depth: 5 })).not.toContain(SK);
    expect(Object.values(a).join()).not.toContain(SK);
  });

  it('signRequest produces headers that verify over the canonical request', () => {
    const a = PentosAgent.fromKey(SK, { now: () => 1_764_245_000_000 });
    const h = a.signRequest({ serviceId: 'svc', method: 'post', url: 'https://x.test/a/b?c=1&d=2', body: '{"q":1}' });
    expect(h[PENTOS_HEADERS.ts]).toBe('1764245000');
    expect(h[PENTOS_HEADERS.nonce]).toMatch(/^[0-9a-f]{32}$/);
    const payload = requestPayload({
      serviceId: 'svc',
      method: 'POST',
      pathAndQuery: '/a/b?c=1&d=2',
      bodySha256Hex: bodyHashHex('{"q":1}'),
      ts: 1764245000,
      nonceHex: h[PENTOS_HEADERS.nonce]!,
    });
    expect(verifyPayload(a.pubkeyHex, payload, h[PENTOS_HEADERS.sig]!)).toBe(true);
    // fresh nonce each time
    expect(a.signRequest({ serviceId: 'svc', method: 'GET', url: 'https://x.test/' })[PENTOS_HEADERS.nonce]).not.toBe(
      h[PENTOS_HEADERS.nonce],
    );
  });

  it('fetch hashes the exact bytes it sends, for every body type', async () => {
    const sent: Array<{ body: Uint8Array; headers: Headers; url: string; method: string }> = [];
    const f = (async (url: URL, init: RequestInit) => {
      sent.push({ url: String(url), method: init.method!, headers: new Headers(init.headers), body: (init.body as Uint8Array) ?? new Uint8Array() });
      return new Response('ok');
    }) as unknown as typeof fetch;
    const a = PentosAgent.fromKey(SK, { fetch: f });
    const bodies = ['héllo', new TextEncoder().encode('bytes'), new URLSearchParams({ a: '1', b: 'x y' }), new Blob(['blob'], { type: 'text/x' }), null];
    for (const body of bodies) await a.fetch('https://x.test/p', { method: body ? 'POST' : 'GET', body, serviceId: 'svc' });
    for (const s of sent) {
      const payload = requestPayload({
        serviceId: 'svc',
        method: s.method,
        pathAndQuery: '/p',
        bodySha256Hex: bodyHashHex(s.body),
        ts: Number(s.headers.get(PENTOS_HEADERS.ts)),
        nonceHex: s.headers.get(PENTOS_HEADERS.nonce)!,
      });
      expect(verifyPayload(a.pubkeyHex, payload, s.headers.get(PENTOS_HEADERS.sig)!)).toBe(true);
    }
    expect(sent[2]!.headers.get('content-type')).toMatch(/x-www-form-urlencoded/);
    expect(sent[3]!.headers.get('content-type')).toBe('text/x');
    await expect(a.fetch('https://x.test/p', { method: 'POST', body: new FormData() as never, serviceId: 'svc' })).rejects.toThrow(
      /cannot be hashed/,
    );
  });

  it('auto-discovers the service id once per origin', async () => {
    let discoveries = 0;
    const f = (async (url: URL | string) => {
      if (String(url).endsWith('/.well-known/pentos.json')) {
        discoveries++;
        return Response.json({ pentos: '1', service_id: 'auto-svc' });
      }
      return new Response('ok');
    }) as unknown as typeof fetch;
    const a = PentosAgent.fromKey(SK, { fetch: f });
    await a.fetch('https://x.test/a');
    await a.fetch('https://x.test/b');
    expect(discoveries).toBe(1);
  });
});

describe('throwIfPentosError', () => {
  it('maps gateway codes to PentosError, from the body or the X-Pentos-Error header (HEAD)', async () => {
    const body = Response.json({ error: 'human_quota_exhausted', remaining: 0, resets_at: 1764288000 }, { status: 429 });
    const e = await throwIfPentosError(body).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(PentosError);
    expect(e).toMatchObject({ status: 429, code: 'human_quota_exhausted', remaining: 0, resetsAt: 1764288000 });
    const head = new Response(null, { status: 401, headers: { 'x-pentos-error': 'revoked' } });
    await expect(throwIfPentosError(head)).rejects.toMatchObject({ code: 'revoked' });
  });

  it('leaves ordinary errors alone', async () => {
    await expect(throwIfPentosError(Response.json({ error: 'not_found' }, { status: 404 }))).resolves.toBeUndefined();
    await expect(throwIfPentosError(new Response('nope', { status: 500 }))).resolves.toBeUndefined();
    await expect(throwIfPentosError(new Response('ok'))).resolves.toBeUndefined();
  });
});
