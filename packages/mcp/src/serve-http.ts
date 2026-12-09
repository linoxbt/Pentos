/**
 * Pentos MCP over Streamable HTTP at /mcp (one agent key per deployment):
 *   claude mcp add --transport http pentos https://<host>/mcp --header "Authorization: Bearer $PENTOS_MCP_TOKEN"
 *
 * /mcp only answers to Host headers it is reachable as: loopback on PORT, plus
 * PENTOS_MCP_PUBLIC_HOSTS (e.g. "mcp.example.com") behind a proxy.
 */
import { config as loadEnv } from 'dotenv';
import { resolve } from 'node:path';
import { assertHttpSafe, httpHostPolicy, loadConfig, configWarnings } from './config';
import { agentFromConfig } from './agent';
import { createPentosMcpServer } from './server';
import { createHttpServer } from './http';

if (process.env.PENTOS_ENV_FILE) loadEnv({ path: resolve(process.env.PENTOS_ENV_FILE), quiet: true });
const cfg = loadConfig();
assertHttpSafe(cfg);
const agent = agentFromConfig(cfg);
const log = (msg: string, data?: object) => console.log(JSON.stringify({ msg, ...data }));
const hostPolicy = httpHostPolicy(cfg);
for (const w of configWarnings(cfg)) log('warning', { warning: w });
const http = createHttpServer(() => createPentosMcpServer({ agent, allowedHosts: cfg.allowedHosts, log }), {
  token: cfg.http.token,
  ...hostPolicy,
});
http.listen(cfg.http.port, cfg.http.host, () =>
  log('pentos mcp ready', {
    url: `http://${cfg.http.host}:${cfg.http.port}/mcp`,
    agent: agent.pubkeyHex,
    auth: !!cfg.http.token,
    dns_rebinding_protection: hostPolicy.dnsRebindingProtection,
    public_hosts: hostPolicy.extraHosts,
  }),
);
