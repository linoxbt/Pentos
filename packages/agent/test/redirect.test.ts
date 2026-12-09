import { expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { PentosAgent } from '../src/index';

const listen = (s: Server) => new Promise<number>((r) => s.listen(0, '127.0.0.1', () => r((s.address() as AddressInfo).port)));

it('discover(), fetch() and quota() do not follow a redirect to another host', async () => {
  const hits: string[] = [];
  const elsewhere = createServer((req, res) => {
    hits.push(`${req.method} ${req.url} signed=${!!req.headers['x-pentos-sig']}`);
    res.writeHead(404).end();
  });
  const ep = await listen(elsewhere);
  const service = createServer((req, res) => res.writeHead(307, { location: `http://127.0.0.1:${ep}${req.url}` }).end());
  const sp = await listen(service);
  const { agent } = PentosAgent.generate({ verifyService: false });
  try {
    await expect(agent.fetch(`http://localhost:${sp}/x`)).rejects.toThrow(/discovery failed/); // no serviceId: discover()
    const res = await agent.fetch(`http://localhost:${sp}/x`, { serviceId: 'svc' });
    expect(res.status).toBe(307); // returned, not followed
    await expect(agent.quota(`http://localhost:${sp}`, 'svc')).rejects.toThrow(/quota headers/);
    expect(hits).toEqual([]);
  } finally {
    elsewhere.close();
    service.close();
  }
});
