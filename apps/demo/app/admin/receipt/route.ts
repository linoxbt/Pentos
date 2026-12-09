import { adminOk, notConfiguredResponse, pushFeed } from '@/lib/demo';
import { guardOr503, json } from '@/lib/http';

export const dynamic = 'force-dynamic';

/**
 * POST /admin/receipt { epoch? }: post an ended epoch's receipt now instead of waiting
 * for the automatic poster (demo and e2e). Defaults to the last ended epoch. The
 * contract only accepts ended epochs, one receipt each.
 */
export async function POST(req: Request): Promise<Response> {
  if (!adminOk(req)) return json(401, { error: 'unauthorized' });
  const off = notConfiguredResponse();
  if (off) return off;
  const gd = await guardOr503();
  if (gd instanceof Response) return gd;
  const body = (await req.json().catch(() => ({}))) as { epoch?: unknown };
  const current = gd.currentEpoch();
  const epoch = body.epoch === undefined ? current - 1 : Number(body.epoch);
  if (!Number.isSafeInteger(epoch) || epoch < 0) return json(400, { error: 'bad_epoch' });
  if (epoch >= current) return json(409, { error: 'epoch_not_ended', epoch, current });
  try {
    const r = await gd.postReceipt(epoch);
    if (!r) return json(200, { epoch, posted: false, reason: 'no_usage' });
    await pushFeed({ kind: 'receipt', text: `Receipt epoch ${epoch}: ${r.humans} humans, ${r.totalUnits} units`, tx: r.txHash });
    return json(200, { epoch, posted: true, ...r });
  } catch (e) {
    console.error('[ticketdrop] receipt failed:', (e as Error).message);
    return json(502, { error: 'receipt_failed', detail: (e as Error).message.slice(0, 300) });
  }
}
