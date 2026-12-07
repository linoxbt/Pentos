export interface McpConfig {
  agentKey: string;
  rpc?: string;
  contract?: string;
  chainId?: string;
  relayerUrl?: string;
  /** host or host:port entries; "*.example.com" matches subdomains */
  allowedHosts: string[];
  http: { host: string; port: number; token?: string };
}

const LOOPBACK = new Set(['127.0.0.1', '::1', 'localhost']);

export function loadConfig(env: Record<string, string | undefined> = process.env): McpConfig {
  const key = (env.PENTOS_AGENT_KEY ?? '').trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(key)) throw new Error('PENTOS_AGENT_KEY must be the agent private key, 32 bytes of hex');
  const allowedHosts = (env.PENTOS_ALLOWED_HOSTS ?? '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  const host = env.HOST ?? '127.0.0.1';
  const token = env.PENTOS_MCP_TOKEN || undefined;
  return {
    agentKey: key,
    rpc: env.PENTOS_RPC,
    contract: env.PENTOS_CONTRACT,
    chainId: env.PENTOS_CHAIN_ID,
    relayerUrl: env.PENTOS_RELAYER_URL,
    allowedHosts,
    http: { host, port: Number(env.PORT ?? 8790), token },
  };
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

export function hostAllowed(url: URL, allowed: readonly string[]): boolean {
  const host = url.hostname.toLowerCase();
  const hostPort = url.port ? `${host}:${url.port}` : host;
  return allowed.some((a) => {
    if (a.startsWith('*.')) return host.endsWith(a.slice(1)) && host.length > a.length - 1;
    return a === hostPort || a === host;
  });
}
