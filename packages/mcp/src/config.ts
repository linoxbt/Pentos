export interface McpConfig {
  agentKey: string;
  rpc?: string;
  contract?: string;
  chainId?: string;
  relayerUrl?: string;
  /** host or host:port entries; "*.example.com" matches subdomains */
  allowedHosts: string[];
  /**
   * HTTP transport. `publicHosts` are Host header values (host or host:port)
   * the server is reached as besides loopback, e.g. behind a reverse proxy.
   */
  http: { host: string; port: number; token?: string; publicHosts: string[] };
  /** verify discovered service ids on-chain (default: when rpc + contract are set; PENTOS_VERIFY_SERVICE=0 turns it off) */
  verifyService?: boolean;
}

const LOOPBACK = new Set(['127.0.0.1', '::1', 'localhost']);

const list = (v: string | undefined) =>
  (v ?? '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);

export function loadConfig(env: Record<string, string | undefined> = process.env): McpConfig {
  const key = (env.PENTOS_AGENT_KEY ?? '').trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(key)) throw new Error('PENTOS_AGENT_KEY must be the agent private key, 32 bytes of hex');
  const host = env.HOST ?? '127.0.0.1';
  const token = env.PENTOS_MCP_TOKEN || undefined;
  const verify = env.PENTOS_VERIFY_SERVICE;
  const rawPort = env.PORT || '8790';
  const port = Number(rawPort);
  if (!/^\d+$/.test(rawPort) || port > 65535) throw new Error('PORT must be an integer 0..65535');
  return {
    agentKey: key,
    rpc: env.PENTOS_RPC,
    contract: env.PENTOS_CONTRACT,
    chainId: env.PENTOS_CHAIN_ID,
    relayerUrl: env.PENTOS_RELAYER_URL,
    allowedHosts: list(env.PENTOS_ALLOWED_HOSTS),
    http: { host, port, token, publicHosts: list(env.PENTOS_MCP_PUBLIC_HOSTS) },
    verifyService: verify === '0' || verify === 'false' ? false : verify === '1' || verify === 'true' ? true : undefined,
  };
}

/**
 * Startup warnings. Service verification (audit S9) only runs when the agent can
 * read the registry, so a missing PENTOS_RPC / PENTOS_CONTRACT turns it off; say
 * so instead of failing open quietly. PENTOS_VERIFY_SERVICE=0 is the explicit opt-out.
 */
export function configWarnings(cfg: McpConfig): string[] {
  const out: string[] = [];
  if (cfg.verifyService === undefined && !(cfg.rpc && cfg.contract)) {
    out.push(
      'service verification is OFF: PENTOS_RPC and PENTOS_CONTRACT are not both set, so a host can claim any service id. Set them, or PENTOS_VERIFY_SERVICE=0 to accept this.',
    );
  }
  if (cfg.verifyService === true && !(cfg.rpc && cfg.contract)) {
    out.push('PENTOS_VERIFY_SERVICE=1 needs PENTOS_RPC and PENTOS_CONTRACT: every paid call will be refused with no_chain_reader.');
  }
  return out;
}

/**
 * The HTTP transport exposes the agent key's powers to whoever can reach it.
 * Off loopback it needs PENTOS_MCP_TOKEN unless explicitly allowed.
 */
export function assertHttpSafe(cfg: McpConfig, env: Record<string, string | undefined> = process.env): void {
  if (cfg.http.token || LOOPBACK.has(cfg.http.host) || env.PENTOS_MCP_ALLOW_PUBLIC === '1') return;
  throw new Error(
    `Refusing to serve MCP on ${cfg.http.host} without PENTOS_MCP_TOKEN: anyone reaching it could act as this agent. ` +
      'Set PENTOS_MCP_TOKEN (clients send Authorization: Bearer <token>), or PENTOS_MCP_ALLOW_PUBLIC=1 to accept that.',
  );
}

/**
 * DNS-rebinding protection for the HTTP transport (audit S8). The server only
 * answers to loopback Host headers on its port plus PENTOS_MCP_PUBLIC_HOSTS.
 * The one exception: a public bind with a bearer token and no listed public
 * hosts answers under any Host name, because the token is what protects it
 * there (a rebinding page cannot know it).
 */
export function httpHostPolicy(cfg: McpConfig): { dnsRebindingProtection: boolean; extraHosts: string[] } {
  const publicBind = !LOOPBACK.has(cfg.http.host);
  if (publicBind && cfg.http.token && cfg.http.publicHosts.length === 0) return { dnsRebindingProtection: false, extraHosts: [] };
  return { dnsRebindingProtection: true, extraHosts: cfg.http.publicHosts };
}

export function hostAllowed(url: URL, allowed: readonly string[]): boolean {
  const host = url.hostname.toLowerCase();
  const hostPort = url.port ? `${host}:${url.port}` : host;
  return allowed.some((a) => {
    if (a.startsWith('*.')) return host.endsWith(a.slice(1)) && host.length > a.length - 1;
    return a === hostPort || a === host;
  });
}
