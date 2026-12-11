import { describe, expect, it } from 'vitest';
import { NativeCometClient, type WebSocketLike } from '../src/comet-ws';
import type { ChainEvent } from '../src/watcher';

class FakeWs implements WebSocketLike {
  static last: FakeWs;
  readyState = 0;
  sent: Array<{ id: number; method: string; params: Record<string, unknown> }> = [];
  onopen: WebSocketLike['onopen'] = null;
  onmessage: WebSocketLike['onmessage'] = null;
  onerror: WebSocketLike['onerror'] = null;
  onclose: WebSocketLike['onclose'] = null;
  closed = false;
  constructor(readonly url: string) {
    FakeWs.last = this;
  }
  send(data: string) {
    this.sent.push(JSON.parse(data));
  }
  close() {
    this.closed = true;
  }
  open() {
    this.readyState = 1;
    this.onopen?.({});
  }
  reply(msg: unknown) {
    this.onmessage?.({ data: JSON.stringify(msg) });
  }
  drop(code = 1006) {
    this.readyState = 3;
    this.onclose?.({ code });
  }
}

const tick = () => new Promise((r) => setTimeout(r, 0));
const Q = "tm.event='Tx' AND execute._contract_address='me1pentos'";

function make() {
  const events: ChainEvent[][] = [];
  const errors: string[] = [];
  const c = new NativeCometClient('wss://rpc.example', Q, (e) => events.push([...e]), (r) => errors.push(r), FakeWs);
  return { c, ws: FakeWs.last, events, errors };
}

describe('NativeCometClient', () => {
  it('connects to <base>/websocket and subscribes to the query once open', async () => {
    const { ws } = make();
    expect(ws.url).toBe('wss://rpc.example/websocket');
    expect(ws.sent).toHaveLength(0);
    ws.open();
    await tick();
    expect(ws.sent).toEqual([{ jsonrpc: '2.0', id: 1, method: 'subscribe', params: { query: Q } }]);
  });

  it('status() waits for the socket, then resolves with the matching reply', async () => {
    const { c, ws } = make();
    const st = c.status();
    ws.open();
    await tick();
    const call = ws.sent.find((m) => m.method === 'status')!;
    ws.reply({ jsonrpc: '2.0', id: call.id, result: { node_info: { network: 'mechain_400-1' } } });
    await expect(st).resolves.toEqual({ node_info: { network: 'mechain_400-1' } });
  });

  it('delivers events of successful txs only, as {type, attributes}', async () => {
    const { ws, events } = make();
    ws.open();
    await tick();
    const tx = (code: number) => ({
      jsonrpc: '2.0',
      id: 1,
      result: {
        query: Q,
        data: {
          type: 'tendermint/event/Tx',
          value: {
            TxResult: {
              result: {
                code,
                events: [{ type: 'wasm-revoke_all', attributes: [{ key: 'did_hash', value: 'ab', index: true }, { key: '_contract_address', value: 'me1pentos' }] }],
              },
            },
          },
        },
      },
    });
    ws.reply(tx(5));
    ws.reply(tx(0));
    expect(events).toEqual([
      [{ type: 'wasm-revoke_all', attributes: [{ key: 'did_hash', value: 'ab' }, { key: '_contract_address', value: 'me1pentos' }] }],
    ]);
  });

  it('a dropped socket reports once and rejects calls in flight', async () => {
    const { c, ws, errors } = make();
    ws.open();
    await tick();
    const st = c.status();
    await tick();
    ws.drop();
    ws.onerror?.({});
    await expect(st).rejects.toThrow('ws closed (1006)');
    expect(errors).toEqual(['ws closed (1006)']);
  });

  it('a socket that never opens makes status() reject instead of hanging', async () => {
    const { c, ws, errors } = make();
    const st = c.status();
    ws.onerror?.({});
    await expect(st).rejects.toThrow();
    expect(errors).toEqual(['ws error']);
  });

  it('a refused subscription is reported as a subscription error', async () => {
    const { ws, errors } = make();
    ws.open();
    await tick();
    ws.reply({ jsonrpc: '2.0', id: 1, error: { code: -32603, message: 'Internal error', data: 'max_subscriptions_per_client reached' } });
    await tick();
    expect(errors).toEqual(['subscription error: max_subscriptions_per_client reached']);
  });

  it('disconnect() closes the socket and does not report an error', async () => {
    const { c, ws, errors } = make();
    ws.open();
    await tick();
    c.disconnect();
    expect(ws.closed).toBe(true);
    ws.drop(1000);
    expect(errors).toEqual([]);
  });
});
