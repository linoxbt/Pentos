#!/usr/bin/env node
/**
 * Pentos MCP over stdio (spec 13):
 *   claude mcp add pentos -e PENTOS_AGENT_KEY=<hex> -e PENTOS_CONTRACT=me1... -e PENTOS_RPC=<rpc> \
 *     -e PENTOS_RELAYER_URL=<url> -e PENTOS_ALLOWED_HOSTS=ticketdrop.example -- node <repo>/packages/mcp/dist/stdio.js
 * Build dist/ first with `pnpm --filter @pentos/mcp build` (one bundled file, runs under
 * plain node). Once @pentos/mcp is published, `npx -y @pentos/mcp` runs the same file.
 * stdout carries the protocol; logs go to stderr and never include the key.
 */
import { config as loadEnv } from 'dotenv';
import { resolve } from 'node:path';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { configWarnings, loadConfig } from './config';
import { agentFromConfig } from './agent';
import { createPentosMcpServer } from './server';

if (process.env.PENTOS_ENV_FILE) loadEnv({ path: resolve(process.env.PENTOS_ENV_FILE), quiet: true });
const cfg = loadConfig();
const agent = agentFromConfig(cfg);
const log = (msg: string, data?: object) => process.stderr.write(`[pentos-mcp] ${msg} ${data ? JSON.stringify(data) : ''}\n`);
const server = createPentosMcpServer({ agent, allowedHosts: cfg.allowedHosts, log });
await server.connect(new StdioServerTransport());
for (const w of configWarnings(cfg)) log(`WARNING ${w}`);
log('ready', { agent: agent.pubkeyHex, allowed_hosts: cfg.allowedHosts });
