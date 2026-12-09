import { describe, expect, it, vi } from 'vitest';
import type { PentosContext, PentosGuard } from '@pentos/gateway';
import { serve, type Passed } from '@/lib/http';

function passed() {
  const settle = vi.fn(async () => undefined);
  const r = {
    request: new Request('http://demo.test/tickets', { method: 'POST' }),
    ctx: {} as PentosContext,
    headers: { 'x-pentos-quota-remaining': '1' },
    who: 'agent',
    guard: { settle } as unknown as PentosGuard,
  } satisfies Passed;
  return { r, settle };
}

describe('serve: settle the charge after the handler', () => {
  it('passes the status to settle and adds the Pentos headers', async () => {
    const { r, settle } = passed();
    const res = await serve(r, () => Response.json({ ok: true }, { status: 201 }));
    expect(res.status).toBe(201);
    expect(res.headers.get('x-pentos-quota-remaining')).toBe('1');
    expect(settle).toHaveBeenCalledWith(r.ctx, 201);
  });

  it('a throwing handler becomes a 500, which settle refunds', async () => {
    const { r, settle } = passed();
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const res = await serve(r, () => {
      throw new Error('store down');
    });
    err.mockRestore();
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'internal' });
    expect(settle).toHaveBeenCalledWith(r.ctx, 500);
  });
});
