import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { PentosAgent, PentosError } from '@pentos/agent';
import { hostAllowed } from './config';

export const BODY_LIMIT = 16 * 1024;
export const TOOL_NAMES = ['pentos_whoami', 'pentos_discover', 'pentos_fetch', 'pentos_quota', 'pentos_pay'] as const;

export interface PentosMcpOptions {
  agent: PentosAgent;
  allowedHosts: readonly string[];
  /** stderr logger; never receives the key */
  log?: (msg: string, data?: object) => void;
}

type ToolResult = {
  content: Array<{ type: 'text'; text: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
};

const ok = (data: Record<string, unknown>): ToolResult => ({
  content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
  structuredContent: data,
});
const fail = (message: string, data: Record<string, unknown> = {}): ToolResult => ({
  content: [{ type: 'text', text: JSON.stringify({ error: message, ...data }, null, 2) }],
  isError: true,
});

/** Headers the model may not set: the SDK signs these, and Host must match the URL. */
const RESERVED = /^(x-pentos-|host$|content-length$)/i;
const SHOWN_HEADERS = /^(content-type|retry-after|location|x-pentos-)/i;

const num = (v: string | null) => (v && /^\d+$/.test(v) ? Number(v) : undefined);

/**
 * Read at most `limit` bytes of a response body, then cancel the stream, so a
 * huge or endless body never sits in memory (or hangs the tool).
 */
export async function readCapped(res: Response, limit: number): Promise<{ bytes: Uint8Array; truncated: boolean }> {
  if (!res.body) return { bytes: new Uint8Array(), truncated: false };
  const reader = res.body.getReader();
  const out = new Uint8Array(limit);
  let n = 0;
  let truncated = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const take = Math.min(value.length, limit - n);
      out.set(value.subarray(0, take), n);
      n += take;
      if (take < value.length || n >= limit) {
        // one more chunk tells "exactly at the limit" from "more than the limit"
        if (take < value.length) truncated = true;
        else {
          const next = await reader.read();
          truncated = !next.done && (next.value?.length ?? 0) > 0;
        }
        break;
      }
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  return { bytes: out.slice(0, n), truncated };
}

/**
 * Spec 13: the model calls tools; this server holds the key and signs. There are
 * deliberately no register, revoke, update or withdraw tools: those need the
 * human's signature, so a compromised model can never widen its own permissions.
 */
export function createPentosMcpServer(o: PentosMcpOptions): McpServer {
  const { agent } = o;
  const log = o.log ?? (() => {});
  const server = new McpServer({ name: 'pentos', version: '0.1.0' });

  const checkUrl = (raw: string): URL | ToolResult => {
    let u: URL;
    try {
      u = new URL(raw);
    } catch {
      return fail('invalid URL');
    }
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return fail('only http(s) URLs');
    if (!hostAllowed(u, o.allowedHosts)) {
      return fail(`host ${u.host} is not in PENTOS_ALLOWED_HOSTS`, { allowed_hosts: [...o.allowedHosts] });
    }
    return u;
  };

  server.registerTool(
    'pentos_whoami',
    {
      title: 'Who am I',
      description:
        "This agent's identity on ME Hub: its public key, the owner address, the first 8 hex of the human's did_hash, scopes, and whether it is currently valid (and why not).",
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async () => {
      try {
        const v = await agent.status();
        return ok({
          agent_pubkey: agent.pubkeyHex,
          owner: v.owner,
          did_hash_prefix: v.did_hash.slice(0, 8),
          label: v.label,
          scopes: v.scopes,
          valid: v.valid,
          reason: v.reason,
          expiry: v.expiry,
          daily_spend_cap_umec: v.daily_spend_cap,
        });
      } catch (e) {
        const m = (e as Error).message;
        if (/not found/i.test(m)) return fail('this agent key is not registered on-chain', { agent_pubkey: agent.pubkeyHex });
        return fail(`chain query failed: ${m.slice(0, 200)}`);
      }
    },
  );

  server.registerTool(
    'pentos_discover',
    {
      title: 'Discover a Pentos service',
      description: "Read a service's /.well-known/pentos.json: its service id, routes with scopes and costs, and quota policy.",
      inputSchema: { base_url: z.string().describe('Service base URL, e.g. https://ticketdrop.example') },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ base_url }) => {
      const u = checkUrl(base_url);
      if (!(u instanceof URL)) return u;
      try {
        return ok({ ...(await agent.discover(u.origin)) });
      } catch (e) {
        return fail((e as Error).message.slice(0, 300));
      }
    },
  );

  server.registerTool(
    'pentos_fetch',
    {
      title: 'Signed request to a Pentos service',
      description:
        'Make an HTTP request signed with this agent key. The service counts it against the shared quota of the human who owns this agent. ' +
        'Pentos refusals (quota exhausted, scope denied, revoked, ...) come back in pentos_error. Body is truncated at 16 KB. Redirects are not followed.',
      inputSchema: {
        url: z.string(),
        method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']).default('GET'),
        headers: z.record(z.string(), z.string()).optional(),
        body: z.string().optional().describe('Request body as text (JSON as a string)'),
      },
      annotations: { readOnlyHint: false, openWorldHint: true },
    },
    async ({ url, method, headers, body }) => {
      const u = checkUrl(url);
      if (!(u instanceof URL)) return u;
      const h = new Headers();
      for (const [k, v] of Object.entries(headers ?? {})) if (!RESERVED.test(k)) h.set(k, v);
      if (body && !h.has('content-type') && /^\s*[[{]/.test(body)) h.set('content-type', 'application/json');
      let res: Response;
      try {
        res = await agent.fetch(u, { method, headers: h, body: body ?? null, redirect: 'manual' });
      } catch (e) {
        if (e instanceof PentosError) {
          log('pentos refusal', { url: u.origin + u.pathname, code: e.code });
          return ok({
            status: e.status,
            headers: {},
            body: JSON.stringify(e.body ?? {}),
            pentos_error: { code: e.code, remaining: e.remaining ?? null, resets_at: e.resetsAt ?? null },
          });
        }
        return fail(`request failed: ${(e as Error).message.slice(0, 300)}`);
      }
      const shown: Record<string, string> = {};
      res.headers.forEach((v, k) => {
        if (SHOWN_HEADERS.test(k)) shown[k] = v;
      });
      let slice: Uint8Array;
      let truncated: boolean;
      try {
        ({ bytes: slice, truncated } = await readCapped(res, BODY_LIMIT));
      } catch (e) {
        return fail(`reading the response failed: ${(e as Error).message.slice(0, 300)}`, { status: res.status });
      }
      const type = res.headers.get('content-type') ?? '';
      const textual = !type || /text|json|xml|javascript|x-www-form-urlencoded/i.test(type);
      const length = num(res.headers.get('content-length'));
      return ok({
        status: res.status,
        headers: shown,
        body: textual ? new TextDecoder().decode(slice) : Buffer.from(slice).toString('base64'),
        body_encoding: textual ? 'utf8' : 'base64',
        truncated,
        // bytes read; the full size is only known from content-length (we stop reading at the cap)
        bytes: slice.length,
        ...(length !== undefined ? { content_length: length } : {}),
      });
    },
  );

  server.registerTool(
    'pentos_quota',
    {
      title: 'Quota left',
      description: "Units left in this agent's human's shared quota at a service, and when the window resets. Consumes nothing.",
      inputSchema: { base_url: z.string() },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ base_url }) => {
      const u = checkUrl(base_url);
      if (!(u instanceof URL)) return u;
      try {
        const q = await agent.quota(u.origin);
        return ok({ remaining: q.remaining, resets_at: q.resetsAt, resets_at_iso: new Date(q.resetsAt * 1000).toISOString() });
      } catch (e) {
        if (e instanceof PentosError) return fail(e.code, { status: e.status });
        return fail((e as Error).message.slice(0, 300));
      }
    },
  );

  server.registerTool(
    'pentos_pay',
    {
      title: "Pay from the human's vault",
      description:
        "Send MEC from this agent's human's vault (amount in umec, base units). Needs the 'pay' scope. The contract enforces this agent's daily cap and the human's shared daily cap.",
      inputSchema: {
        to: z.string().describe('Recipient address (me1...)'),
        amount_umec: z.string().regex(/^[1-9][0-9]*$/).describe('Amount in base units, e.g. "10000" = 0.01 MEC at 6 decimals'),
        memo: z.string().max(256).optional().describe('Not sent on-chain; echoed back and logged'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    async ({ to, amount_umec, memo }) => {
      let scopes: string[];
      try {
        const v = await agent.status();
        if (!v.valid) return fail(`agent is not valid: ${v.reason}`);
        scopes = v.scopes;
      } catch (e) {
        return fail(`chain query failed: ${(e as Error).message.slice(0, 200)}`);
      }
      if (!scopes.includes('pay')) return fail("this agent does not have the 'pay' scope; ask its human to grant it in the console");
      try {
        const r = await agent.pay({ to, amount: amount_umec });
        log('pay ok', { to, amount_umec, tx_hash: r.txHash, memo });
        return ok({ tx_hash: r.txHash, height: r.height, ...(memo ? { memo } : {}) });
      } catch (e) {
        if (e instanceof PentosError) return fail(e.code, { status: e.status, ...(e.body as object) });
        return fail((e as Error).message.slice(0, 300));
      }
    },
  );

  return server;
}
