import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { timingSafeEqual } from 'node:crypto';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

function authorized(req: IncomingMessage, token?: string): boolean {
  if (!token) return true;
  const got = Buffer.from(String(req.headers.authorization ?? ''));
  const want = Buffer.from(`Bearer ${token}`);
  return got.length === want.length && timingSafeEqual(got, want);
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > 1_000_000) throw new Error('body too large');
    chunks.push(c as Buffer);
  }
  const s = Buffer.concat(chunks).toString('utf8');
  return s ? JSON.parse(s) : undefined;
}

const json = (res: ServerResponse, status: number, body: object) => {
  res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
};

export interface HttpServerOptions {
  /** require `Authorization: Bearer <token>` on /mcp */
  token?: string;
  /**
   * Host header values accepted on /mcp (DNS-rebinding protection, audit S8).
   * Default: 127.0.0.1, localhost and [::1] on the port the server listens on.
   * `extraHosts` are added to that default (e.g. a public host behind a proxy).
   */
  allowedHosts?: string[];
  extraHosts?: string[];
  /** turn the Host/Origin check off; only sensible with a token on a public host */
  dnsRebindingProtection?: boolean;
}

/** Host header values for loopback on `port`. */
export function loopbackHosts(port: number): string[] {
  return [`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`];
}

/**
 * Streamable HTTP on /mcp, stateless: each request gets a fresh server and
 * transport (the SDK's recommended pattern when there is no session state).
 *
 * A web page in the user's browser can reach a loopback port, and with DNS
 * rebinding it can even read the answers. So /mcp only answers requests whose
 * Host is one this server is reachable as (loopback on its own port, plus any
 * configured public host), and refuses a browser Origin that is not one of them.
 */
export function createHttpServer(makeServer: () => McpServer, opts: HttpServerOptions = {}): Server {
  const protect = opts.dnsRebindingProtection ?? true;
  let hosts: string[] | undefined;
  const allowed = (): string[] => {
    if (hosts) return hosts;
    const port = (server.address() as AddressInfo | null)?.port;
    const base = opts.allowedHosts ?? (port ? loopbackHosts(port) : []);
    hosts = [...base, ...(opts.extraHosts ?? [])].map((h) => h.toLowerCase());
    return hosts;
  };
  const origins = () => allowed().flatMap((h) => [`http://${h}`, `https://${h}`]);

  const server = createServer(async (req, res) => {
    const path = (req.url ?? '/').split('?')[0];
    if (path === '/healthz') return json(res, 200, { ok: true });
    if (path !== '/mcp') return json(res, 404, { error: 'not_found' });
    if (protect) {
      const host = String(req.headers.host ?? '').toLowerCase();
      if (!allowed().includes(host)) return json(res, 403, { error: 'forbidden_host' });
      const origin = req.headers.origin;
      if (origin && !origins().includes(origin.toLowerCase())) return json(res, 403, { error: 'forbidden_origin' });
    }
    if (!authorized(req, opts.token)) return json(res, 401, { error: 'unauthorized' });
    if (req.method !== 'POST') {
      return json(res, 405, { jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed (stateless server)' }, id: null });
    }
    let body: unknown;
    try {
      body = await readJson(req);
    } catch {
      return json(res, 400, { jsonrpc: '2.0', error: { code: -32700, message: 'Parse error' }, id: null });
    }
    const mcp = makeServer();
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
      // the SDK's own check, on the same lists (defence in depth)
      ...(protect ? { enableDnsRebindingProtection: true, allowedHosts: allowed(), allowedOrigins: origins() } : {}),
    });
    res.on('close', () => {
      void transport.close();
      void mcp.close();
    });
    try {
      await mcp.connect(transport);
      await transport.handleRequest(req, res, body);
    } catch (e) {
      if (!res.headersSent) json(res, 500, { jsonrpc: '2.0', error: { code: -32603, message: (e as Error).message }, id: null });
    }
  });
  return server;
}
