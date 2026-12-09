import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AddressInfo } from 'node:net';
import { request as httpRequest, type Server } from 'node:http';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { PentosAgent } from '@pentos/agent';
import { payPayload, verifyPayload, type AgentView } from '@pentos/shared';
import { MemoryStore, pentosGuard, RegistryCache } from '@pentos/gateway';
import { withPentos, pentosDiscovery } from '@pentos/gateway/next';
import { FakeChain, POLICY, view } from '../../gateway/test/helpers';
import {
  createHttpServer,
  createPentosMcpServer,
  hostAllowed,
  httpHostPolicy,
  loadConfig,
  loopbackHosts,
  assertHttpSafe,
  readCapped,
  TOOL_NAMES,
} from '../src/index';

const SK = '42'.repeat(32);
const ORIGIN = 'https://ticketdrop.test';
const RELAYER = 'https://relayer.test';
const CHAIN_ID = 'pentos-devnet-1';
const CONTRACT = 'me1contract';

/** In-process world: the TicketDrop gateway and a relayer, reached through the agent's fetch. */
function world() {
  const chain = new FakeChain();
  const policy = { ...POLICY, per_human: { window: '1d' as const, units: 3 }, min_reputation: 0 };
  const guard = pentosGuard({
    policy,
    redis: new MemoryStore(),
    registry: new RegistryCache(chain),
    unsafeSkipBootCheck: true,
    gatewayPubkey: '02' + 'ee'.repeat(32),
  });
  const tickets = withPentos(async (req) => {
    const body = await req.text();
    return Response.json({ ok: true, echo: body, big: 'x'.repeat(Number(new URL(req.url).searchParams.get('pad') ?? 0)) }, { status: 201 });
  }, guard);
  const events = withPentos(async () => Response.json([{ id: 7 }]), guard);
  let pulls = 0;
  const endless = withPentos(
    async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          pull(ctrl) {
            pulls++;
            ctrl.enqueue(new Uint8Array(4096).fill(120));
          },
        }),
        { headers: { 'content-type': 'text/plain' } },
      ),
    guard,
  );
  const discovery = pentosDiscovery(guard);
  const payments: Array<{ to: string; amount: string; nonce: number }> = [];

  const route = async (req: Request): Promise<Response> => {
    const u = new URL(req.url);
    if (u.origin === RELAYER && u.pathname === '/v1/pay') {
      const b = (await req.json()) as { agent_pubkey: string; to: string; amount: string; nonce: number; expiry: number; sig: string };
      const v = chain.agents.get(b.agent_pubkey)!;
      if (b.nonce !== v.nonce + 1) return Response.json({ reason: 'BadNonce' }, { status: 400 });
      const payload = payPayload({ chainId: CHAIN_ID, contract: CONTRACT, agentPubkey: b.agent_pubkey, to: b.to, amount: b.amount, nonce: b.nonce, expiry: b.expiry });
      if (!verifyPayload(b.agent_pubkey, payload, b.sig)) return Response.json({ reason: 'BadSignature' }, { status: 400 });
      if (BigInt(b.amount) > 100_000n) return Response.json({ reason: 'HumanCapExceeded' }, { status: 400 });
      v.nonce = b.nonce;
      payments.push({ to: b.to, amount: b.amount, nonce: b.nonce });
      return Response.json({ tx_hash: 'AB'.repeat(32), height: 99 });
    }
    if (u.origin !== ORIGIN) return new Response('unexpected host', { status: 599 });
    if (u.pathname === '/.well-known/pentos.json' || u.pathname.startsWith('/pentos/')) {
      return u.pathname === '/.well-known/pentos.json' ? discovery() : tickets(req, undefined);
    }
    if (u.pathname === '/events/endless') return endless(req, undefined);
    if (u.pathname.startsWith('/events')) return events(req, undefined);
    return tickets(req, undefined);
  };
  const f = (async (input: URL | string | Request, init?: RequestInit) => route(new Request(input, init))) as typeof fetch;
  const agent = PentosAgent.fromKey(SK, {
    fetch: f,
    queryAgent: async (pk) => {
      const v = chain.agents.get(pk);
      if (!v) throw new Error('Query failed: agent not found');
      return { ...v };
    },
    relayerUrl: RELAYER,
    chainId: CHAIN_ID,
    contract: CONTRACT,
  });
  chain.agents.set(agent.pubkeyHex, view(agent.pubkeyHex));
  const logs: string[] = [];
  const make = () =>
    createPentosMcpServer({ agent, allowedHosts: ['ticketdrop.test'], log: (m, d) => logs.push(`${m} ${JSON.stringify(d ?? {})}`) });
  return { chain, agent, make, payments, logs, endlessPulls: () => pulls, setView: (over: Partial<AgentView>) => chain.agents.set(agent.pubkeyHex, view(agent.pubkeyHex, over)) };
}

async function inMemoryClient(make: () => ReturnType<typeof createPentosMcpServer>) {
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await make().connect(st);
  const client = new Client({ name: 'test', version: '0' });
  await client.connect(ct);
  return client;
}

type Out = { structuredContent?: Record<string, any>; isError?: boolean; content: Array<{ type: string; text: string }> };
const call = async (c: Client, name: string, args: Record<string, unknown> = {}) => (await c.callTool({ name, arguments: args })) as Out;
const errText = (r: Out) => JSON.parse(r.content[0]!.text).error as string;

describe('pentos mcp over an in-memory MCP client', () => {
  let w: ReturnType<typeof world>;
  let c: Client;
  beforeAll(async () => {
    w = world();
    c = await inMemoryClient(w.make);
  });

  it('lists exactly the five tools, none that could widen permissions', async () => {
    const { tools } = await c.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([...TOOL_NAMES].sort());
    expect(tools.find((t) => t.name === 'pentos_whoami')!.annotations?.readOnlyHint).toBe(true);
    for (const t of tools) expect(t.name).not.toMatch(/register|revoke|update|withdraw|bind/);
  });

  it('pentos_whoami reports identity and validity, never the key', async () => {
    const r = await call(c, 'pentos_whoami');
    expect(r.structuredContent).toMatchObject({
      agent_pubkey: w.agent.pubkeyHex,
      owner: 'me1ownera',
      did_hash_prefix: 'a1a1a1a1',
      scopes: ['tickets:buy', 'api:read'],
      valid: true,
      reason: null,
    });
    expect(JSON.stringify(r)).not.toContain(SK);
    w.setView({ valid: false, reason: 'revoked' });
    expect((await call(c, 'pentos_whoami')).structuredContent).toMatchObject({ valid: false, reason: 'revoked' });
    w.setView({});
  });

  it('pentos_discover reads the policy', async () => {
    const r = await call(c, 'pentos_discover', { base_url: `${ORIGIN}/anything` });
    expect(r.structuredContent).toMatchObject({ service_id: POLICY.service_id, policy: { per_human: { units: 3 } } });
  });

  it('pentos_fetch signs, consumes quota, and reports Pentos refusals as pentos_error', async () => {
    const ok = await call(c, 'pentos_fetch', { url: `${ORIGIN}/tickets`, method: 'POST', body: '{"qty":1}' });
    expect(ok.isError).toBeFalsy();
    expect(ok.structuredContent).toMatchObject({ status: 201, truncated: false, headers: { 'x-pentos-remaining': '2' } });
    expect(JSON.parse(ok.structuredContent!.body)).toMatchObject({ ok: true, echo: '{"qty":1}' });
    // the model cannot forge or strip Pentos headers
    const forged = await call(c, 'pentos_fetch', {
      url: `${ORIGIN}/events/7`,
      headers: { 'X-Pentos-Agent': '02' + '00'.repeat(32), 'x-pentos-sig': 'zz', accept: 'application/json' },
    });
    expect(forged.structuredContent).toMatchObject({ status: 200 });
    // quota tool sees the same counter
    expect((await call(c, 'pentos_quota', { base_url: ORIGIN })).structuredContent).toMatchObject({ remaining: 2 });
    await call(c, 'pentos_fetch', { url: `${ORIGIN}/tickets`, method: 'POST', body: '{}' });
    await call(c, 'pentos_fetch', { url: `${ORIGIN}/tickets`, method: 'POST', body: '{}' });
    const out = await call(c, 'pentos_fetch', { url: `${ORIGIN}/tickets`, method: 'POST', body: '{}' });
    expect(out.isError).toBeFalsy();
    expect(out.structuredContent).toMatchObject({ status: 429, pentos_error: { code: 'human_quota_exhausted', remaining: 0 } });
    expect(out.structuredContent!.pentos_error.resets_at).toBeGreaterThan(0);
    const q = await call(c, 'pentos_quota', { base_url: ORIGIN });
    expect(q.structuredContent).toMatchObject({ remaining: 0 });
    expect(q.structuredContent!.resets_at_iso).toMatch(/T00:00:00.000Z$/);
  });

  it('pentos_fetch truncates bodies at 16 KB and refuses hosts outside the allowlist', async () => {
    const w2 = world();
    const c2 = await inMemoryClient(w2.make);
    const big = await call(c2, 'pentos_fetch', { url: `${ORIGIN}/events?pad=40000` });
    expect(big.structuredContent!.status).toBe(200);
    const huge = await call(c2, 'pentos_fetch', { url: `${ORIGIN}/tickets?pad=40000`, method: 'POST', body: '{}' });
    expect(huge.structuredContent).toMatchObject({ status: 201, truncated: true });
    expect(huge.structuredContent!.body.length).toBe(16 * 1024);
    expect(huge.structuredContent!.bytes).toBe(16 * 1024);
    // an endless body: the tool stops reading at the cap instead of buffering forever
    const endless = await call(c2, 'pentos_fetch', { url: `${ORIGIN}/events/endless` });
    expect(endless.structuredContent).toMatchObject({ status: 200, truncated: true, bytes: 16 * 1024 });
    expect(w2.endlessPulls()).toBeLessThan(10);
    for (const url of ['https://evil.test/tickets', 'https://ticketdrop.test.evil.test/', 'file:///etc/passwd', 'not a url']) {
      const r = await call(c2, 'pentos_fetch', { url });
      expect(r.isError).toBe(true);
    }
    const r = await call(c2, 'pentos_discover', { base_url: 'https://evil.test' });
    expect(errText(r)).toMatch(/not in PENTOS_ALLOWED_HOSTS/);
  });

  it('pentos_pay is refused without the pay scope and works with it', async () => {
    const w3 = world();
    const c3 = await inMemoryClient(w3.make);
    const no = await call(c3, 'pentos_pay', { to: 'me1merchant', amount_umec: '1000' });
    expect(no.isError).toBe(true);
    expect(errText(no)).toMatch(/'pay' scope/);
    expect(w3.payments).toHaveLength(0);

    w3.setView({ scopes: ['pay'], daily_spend_cap: '100000' });
    const yes = await call(c3, 'pentos_pay', { to: 'me1merchant', amount_umec: '1000', memo: 'ticket 7' });
    expect(yes.isError).toBeFalsy();
    expect(yes.structuredContent).toMatchObject({ tx_hash: 'AB'.repeat(32), height: 99, memo: 'ticket 7' });
    expect(w3.payments).toEqual([{ to: 'me1merchant', amount: '1000', nonce: 1 }]);

    const cap = await call(c3, 'pentos_pay', { to: 'me1merchant', amount_umec: '999999' });
    expect(cap.isError).toBe(true);
    expect(errText(cap)).toBe('HumanCapExceeded');

    const bad = await c3.callTool({ name: 'pentos_pay', arguments: { to: 'me1merchant', amount_umec: '-5' } });
    expect(bad.isError).toBe(true);

    w3.setView({ scopes: ['pay'], valid: false, reason: 'expired' });
    expect(errText(await call(c3, 'pentos_pay', { to: 'me1merchant', amount_umec: '1' }))).toMatch(/not valid: expired/);
    expect(w3.logs.join('\n')).not.toContain(SK);
  });

  it('whoami on an unregistered key says so', async () => {
    const w4 = world();
    w4.chain.agents.clear();
    const c4 = await inMemoryClient(w4.make);
    const r = await call(c4, 'pentos_whoami');
    expect(r.isError).toBe(true);
    expect(errText(r)).toMatch(/not registered/);
  });
});

describe('pentos mcp over Streamable HTTP', () => {
  let http: Server;
  let base: string;
  let w: ReturnType<typeof world>;
  beforeAll(async () => {
    w = world();
    http = createHttpServer(w.make, { token: 'sekrit' });
    await new Promise<void>((r) => http.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise<void>((r) => http.close(() => r())));

  it('serves the tools at /mcp to an authorized client', async () => {
    const client = new Client({ name: 'http-test', version: '0' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { authorization: 'Bearer sekrit' } } }),
    );
    expect((await client.listTools()).tools).toHaveLength(5);
    const r = (await client.callTool({ name: 'pentos_fetch', arguments: { url: `${ORIGIN}/tickets`, method: 'POST', body: '{}' } })) as Out;
    expect(r.structuredContent).toMatchObject({ status: 201 });
    const who = (await client.callTool({ name: 'pentos_whoami', arguments: {} })) as Out;
    expect(who.structuredContent!.agent_pubkey).toBe(w.agent.pubkeyHex);
    await client.close();
  });

  it('rejects missing or wrong bearer tokens', async () => {
    const init = { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: '{}' };
    expect((await fetch(`${base}/mcp`, init)).status).toBe(401);
    expect((await fetch(`${base}/mcp`, { ...init, headers: { ...init.headers, authorization: 'Bearer nope' } })).status).toBe(401);
    expect((await fetch(`${base}/healthz`)).status).toBe(200);
    expect((await fetch(`${base}/other`)).status).toBe(404);
  });
});

/** Raw HTTP POST with a chosen Host header (fetch does not let us set Host). */
function rawPost(port: number, headers: Record<string, string>, body = '{}'): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { host: '127.0.0.1', port, path: '/mcp', method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers } },
      (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      },
    );
    req.on('error', reject);
    req.end(body);
  });
}

const INIT = JSON.stringify({
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '0' } },
});

describe('DNS-rebinding protection on the HTTP transport (audit S8)', () => {
  let http: Server;
  let port: number;
  beforeAll(async () => {
    const w = world();
    http = createHttpServer(w.make, { extraHosts: ['mcp.example.com'] });
    await new Promise<void>((r) => http.listen(0, '127.0.0.1', r));
    port = (http.address() as AddressInfo).port;
  });
  afterAll(() => new Promise<void>((r) => http.close(() => r())));

  it('answers loopback Host headers on its own port, and configured public hosts', async () => {
    expect(await rawPost(port, { host: `127.0.0.1:${port}` }, INIT)).toBe(200);
    expect(await rawPost(port, { host: `localhost:${port}` }, INIT)).toBe(200);
    expect(await rawPost(port, { host: 'mcp.example.com' }, INIT)).toBe(200);
  });

  it('refuses a rebound Host name or another port', async () => {
    expect(await rawPost(port, { host: `attacker.example:${port}` }, INIT)).toBe(403);
    expect(await rawPost(port, { host: `localhost:${port + 1}` }, INIT)).toBe(403);
    expect(await rawPost(port, { host: 'localhost' }, INIT)).toBe(403);
  });

  it('refuses a cross-site browser Origin even with a good Host', async () => {
    expect(await rawPost(port, { host: `localhost:${port}`, origin: 'https://evil.example' }, INIT)).toBe(403);
    expect(await rawPost(port, { host: `localhost:${port}`, origin: `http://localhost:${port}` }, INIT)).toBe(200);
  });

  it('host policy: loopback always pinned; a public bind with a token and no listed hosts relies on the token', () => {
    const loop = loadConfig({ PENTOS_AGENT_KEY: SK });
    expect(httpHostPolicy(loop)).toEqual({ dnsRebindingProtection: true, extraHosts: [] });
    const pub = loadConfig({ PENTOS_AGENT_KEY: SK, HOST: '0.0.0.0', PENTOS_MCP_TOKEN: 't' });
    expect(httpHostPolicy(pub)).toEqual({ dnsRebindingProtection: false, extraHosts: [] });
    const named = loadConfig({ PENTOS_AGENT_KEY: SK, HOST: '0.0.0.0', PENTOS_MCP_TOKEN: 't', PENTOS_MCP_PUBLIC_HOSTS: 'MCP.example.com, mcp.example.com:443' });
    expect(httpHostPolicy(named)).toEqual({ dnsRebindingProtection: true, extraHosts: ['mcp.example.com', 'mcp.example.com:443'] });
    expect(loopbackHosts(8790)).toEqual(['127.0.0.1:8790', 'localhost:8790', '[::1]:8790']);
  });
});

describe('readCapped', () => {
  const stream = (chunks: number[]) =>
    new Response(
      new ReadableStream<Uint8Array>({
        start(c) {
          for (const n of chunks) c.enqueue(new Uint8Array(n).fill(97));
          c.close();
        },
      }),
    );
  it('reads up to the cap and says whether there was more', async () => {
    expect(await readCapped(stream([10, 10]), 30)).toMatchObject({ truncated: false });
    expect((await readCapped(stream([10, 10]), 30)).bytes.length).toBe(20);
    expect(await readCapped(stream([10, 10]), 20)).toMatchObject({ truncated: false });
    expect(await readCapped(stream([10, 10, 1]), 20)).toMatchObject({ truncated: true });
    const r = await readCapped(stream([15, 15]), 20);
    expect(r).toMatchObject({ truncated: true });
    expect(r.bytes.length).toBe(20);
    expect(await readCapped(new Response(null), 20)).toMatchObject({ truncated: false });
  });
});

describe('config', () => {
  it('requires a hex key and parses the allowlist', () => {
    expect(() => loadConfig({})).toThrow(/PENTOS_AGENT_KEY/);
    const cfg = loadConfig({ PENTOS_AGENT_KEY: SK.toUpperCase(), PENTOS_ALLOWED_HOSTS: ' TicketDrop.test , *.svc.example,localhost:3000' });
    expect(cfg.agentKey).toBe(SK);
    expect(cfg.allowedHosts).toEqual(['ticketdrop.test', '*.svc.example', 'localhost:3000']);
    expect(hostAllowed(new URL('https://ticketdrop.test/x'), cfg.allowedHosts)).toBe(true);
    expect(hostAllowed(new URL('https://a.svc.example'), cfg.allowedHosts)).toBe(true);
    expect(hostAllowed(new URL('https://svc.example'), cfg.allowedHosts)).toBe(false);
    expect(hostAllowed(new URL('https://evilsvc.example'), cfg.allowedHosts)).toBe(false);
    expect(hostAllowed(new URL('http://localhost:3000'), cfg.allowedHosts)).toBe(true);
    expect(hostAllowed(new URL('http://localhost:4000'), cfg.allowedHosts)).toBe(false);
    expect(hostAllowed(new URL('https://ticketdrop.test.evil'), cfg.allowedHosts)).toBe(false);
  });

  it('refuses a public HTTP bind without a token', () => {
    const cfg = loadConfig({ PENTOS_AGENT_KEY: SK, HOST: '0.0.0.0' });
    expect(() => assertHttpSafe(cfg, {})).toThrow(/PENTOS_MCP_TOKEN/);
    expect(() => assertHttpSafe(cfg, { PENTOS_MCP_ALLOW_PUBLIC: '1' })).not.toThrow();
    expect(() => assertHttpSafe(loadConfig({ PENTOS_AGENT_KEY: SK }), {})).not.toThrow();
  });
});

describe('config warnings (verification must not be silently off)', async () => {
  const { configWarnings, loadConfig } = await import('../src/config');
  const KEY = 'a'.repeat(64);

  it('warns when the registry cannot be read and no explicit choice was made', () => {
    expect(configWarnings(loadConfig({ PENTOS_AGENT_KEY: KEY }))).toEqual([expect.stringMatching(/service verification is OFF/)]);
  });

  it('is quiet with a chain reader, or with an explicit opt-out', () => {
    expect(configWarnings(loadConfig({ PENTOS_AGENT_KEY: KEY, PENTOS_RPC: 'http://rpc', PENTOS_CONTRACT: 'me1c' }))).toEqual([]);
    expect(configWarnings(loadConfig({ PENTOS_AGENT_KEY: KEY, PENTOS_VERIFY_SERVICE: '0' }))).toEqual([]);
  });

  it('flags a forced verification that can never pass, and a bad port', () => {
    expect(configWarnings(loadConfig({ PENTOS_AGENT_KEY: KEY, PENTOS_VERIFY_SERVICE: '1' }))).toEqual([expect.stringMatching(/no_chain_reader/)]);
    expect(() => loadConfig({ PENTOS_AGENT_KEY: KEY, PORT: 'http' })).toThrow(/PORT/);
  });
});
