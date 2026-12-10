import { describe, expect, it } from 'vitest';
import type { RpcClient } from '@cosmjs/tendermint-rpc';
import { FallbackRpcClient, GetRpcClient, uriFor } from '../src/rpc';

type Req = Parameters<RpcClient['execute']>[0];
const req = (method: string, params: Record<string, unknown> = {}): Req => ({ jsonrpc: '2.0', id: 7, method, params }) as unknown as Req;

describe('CometBFT URI form', () => {
  it('quotes strings, hex-encodes bytes and keeps bools bare', () => {
    const q = new URL(uriFor('https://rpc.test/', req('abci_query', { path: '/cosmwasm.wasm.v1.Query/SmartContractState', data: 'abcd', prove: false, height: '12' })));
    expect(q.pathname).toBe('/abci_query');
    expect(q.searchParams.get('path')).toBe('"/cosmwasm.wasm.v1.Query/SmartContractState"');
    expect(q.searchParams.get('data')).toBe('0xabcd');
    expect(q.searchParams.get('prove')).toBe('false');
    expect(q.searchParams.get('height')).toBe('"12"');
  });

  it('turns a base64 tx into 0x-hex', () => {
    const q = new URL(uriFor('https://rpc.test', req('broadcast_tx_sync', { tx: btoa('\x01\x02\xff') })));
    expect(q.searchParams.get('tx')).toBe('0x0102ff');
  });
});

describe('POST to GET fallback', () => {
  const ok = { jsonrpc: '2.0' as const, id: 7, result: { via: 'post' } };
  const getFetch: typeof fetch = async () => new Response(JSON.stringify({ jsonrpc: '2.0', id: -1, result: { via: 'get' } }));

  it('retries a gateway 503 as GET, then stays on GET for a while', async () => {
    let posts = 0;
    let now = 0;
    const post = { execute: async () => (posts++, Promise.reject(new Error('Bad status on response: 503'))), disconnect: () => {} };
    const reasons: string[] = [];
    const c = new FallbackRpcClient(post, new GetRpcClient('https://rpc.test', 1000, getFetch), { preferGetMs: 60_000, onFallback: (r) => reasons.push(r), now: () => now });
    expect(await c.execute(req('status'))).toEqual({ jsonrpc: '2.0', id: 7, result: { via: 'get' } });
    await c.execute(req('status'));
    expect(posts).toBe(1);
    now = 61_000;
    await c.execute(req('status'));
    expect(posts).toBe(2);
    expect(reasons[0]).toMatch(/status: Bad status on response: 503; retrying as GET/);
  });

  it('passes other errors through and uses POST while it works', async () => {
    const post = { execute: async () => ok, disconnect: () => {} };
    const c = new FallbackRpcClient(post, new GetRpcClient('https://rpc.test', 1000, getFetch), { preferGetMs: 1 });
    expect(await c.execute(req('status'))).toBe(ok);
    const bad = { execute: async () => Promise.reject(new Error('Bad status on response: 400')), disconnect: () => {} };
    await expect(new FallbackRpcClient(bad, new GetRpcClient('https://rpc.test', 1000, getFetch), { preferGetMs: 1 }).execute(req('status'))).rejects.toThrow(/400/);
  });

  it('surfaces JSON-RPC errors from the GET form', async () => {
    const errFetch: typeof fetch = async () => new Response(JSON.stringify({ jsonrpc: '2.0', id: -1, error: { code: -32603, message: 'Internal error', data: 'tx parse error' } }), { status: 500 });
    await expect(new GetRpcClient('https://rpc.test', 1000, errFetch).execute(req('broadcast_tx_sync', { tx: 'AA==' }))).rejects.toThrow(/tx parse error/);
  });
});
