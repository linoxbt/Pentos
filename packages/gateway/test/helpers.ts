import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createServer } from 'node:net';
import type { AgentView, Policy, ReputationView, ServiceView } from '@pentos/shared';
import type { ChainReader } from '../src/registry';

export const POLICY: Policy = {
  pentos: '1',
  service_id: 'ticketdrop-test',
  routes: {
    'POST /tickets': { scope: 'tickets:buy', cost: 1 },
    'GET /events': { scope: 'api:read', cost: 0 },
    'GET /events/:id': { scope: 'api:read', cost: 0 },
  },
  per_human: { window: '1d', units: 2 },
  per_agent: { window: '1d', units: 0 },
  min_reputation: 300,
  require_bound: true,
};

export const DID_A = 'a1'.repeat(32);
export const DID_B = 'b2'.repeat(32);

export function view(pubkey: string, over: Partial<AgentView> = {}): AgentView {
  return {
    agent_pubkey: pubkey,
    owner: over.did_hash === DID_B ? 'me1ownerb' : 'me1ownera',
    did_hash: DID_A,
    label: 'test',
    scopes: ['tickets:buy', 'api:read'],
    daily_spend_cap: '0',
    expiry: 4_000_000_000,
    epoch: 0,
    principal_epoch: 0,
    nonce: 0,
    valid: true,
    reason: null,
    ...over,
  };
}

/** In-memory ChainReader. Set `down` to simulate an unreachable chain. */
export class FakeChain implements ChainReader {
  agents = new Map<string, AgentView>();
  reps = new Map<string, number>();
  services = new Map<string, ServiceView>();
  down = false;
  calls = { agent: 0, reputation: 0 };

  async agent(pk: string) {
    this.calls.agent++;
    if (this.down) throw new Error('ECONNREFUSED');
    return this.agents.get(pk) ?? null;
  }
  async reputation(owner: string): Promise<ReputationView> {
    this.calls.reputation++;
    if (this.down) throw new Error('ECONNREFUSED');
    return { tenure_days: 0, reports_against: 0, revocations: 0, bound: true, score: this.reps.get(owner) ?? 500 };
  }
  async service(id: string) {
    if (this.down) throw new Error('ECONNREFUSED');
    return this.services.get(id) ?? null;
  }
}

export async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.listen(0, '127.0.0.1', () => {
      const port = (s.address() as { port: number }).port;
      s.close(() => resolve(port));
    });
    s.on('error', reject);
  });
}

export const REDIS_BIN = process.env.REDIS_SERVER_BIN ?? '/usr/bin/redis-server';
export const hasRedis = !!process.env.PENTOS_TEST_REDIS_URL || existsSync(REDIS_BIN);

/** Start a throwaway redis-server (no persistence) unless PENTOS_TEST_REDIS_URL is set. */
export async function startRedis(): Promise<{ url: string; stop: () => Promise<void> }> {
  if (process.env.PENTOS_TEST_REDIS_URL) return { url: process.env.PENTOS_TEST_REDIS_URL, stop: async () => {} };
  const port = await freePort();
  const proc: ChildProcess = spawn(REDIS_BIN, ['--port', String(port), '--bind', '127.0.0.1', '--save', '', '--appendonly', 'no'], {
    stdio: 'ignore',
  });
  const url = `redis://127.0.0.1:${port}`;
  const { Redis } = await import('ioredis');
  for (let i = 0; i < 50; i++) {
    const c = new Redis(url, { lazyConnect: true, maxRetriesPerRequest: 0, retryStrategy: () => null });
    try {
      await c.connect();
      await c.ping();
      c.disconnect();
      break;
    } catch {
      c.disconnect();
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  return {
    url,
    stop: async () => {
      proc.kill('SIGTERM');
    },
  };
}
