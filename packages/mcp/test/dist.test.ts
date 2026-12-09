import { describe, expect, it } from 'vitest';
import { execFileSync, spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const pkg = fileURLToPath(new URL('..', import.meta.url));

/** Audit M7: the bin must run under plain node (no tsx), from the bundled dist/. */
describe('dist build', () => {
  it('builds dist/stdio.js that plain node runs as an MCP server over stdio', async () => {
    execFileSync(process.execPath, ['build.mjs'], { cwd: pkg, stdio: 'pipe' });
    const manifest = JSON.parse(readFileSync(`${pkg}/package.json`, 'utf8')) as { bin: Record<string, string> };
    expect(manifest.bin['pentos-mcp']).toBe('./dist/stdio.js');
    const file = `${pkg}/dist/stdio.js`;
    expect(readFileSync(file, 'utf8').startsWith('#!/usr/bin/env node\n')).toBe(true);

    const child = spawn(process.execPath, [file], {
      env: { PATH: process.env.PATH, PENTOS_AGENT_KEY: '42'.repeat(32), PENTOS_ALLOWED_HOSTS: 'example.test' },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    const send = (m: object) => child.stdin.write(`${JSON.stringify(m)}\n`);
    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '0' } } });
    send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    try {
      const deadline = Date.now() + 15_000;
      while (!out.includes('"id":2') && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
      const lines = out.trim().split('\n').map((l) => JSON.parse(l) as { id?: number; result?: any });
      expect(lines.find((l) => l.id === 1)?.result.serverInfo.name).toBe('pentos');
      expect(lines.find((l) => l.id === 2)?.result.tools.map((t: { name: string }) => t.name)).toContain('pentos_fetch');
    } finally {
      child.kill();
    }
  }, 30_000);
});
