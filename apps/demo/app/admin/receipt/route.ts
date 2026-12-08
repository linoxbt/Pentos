import { adminOk, pushFeed } from '@/lib/demo';
import { guardOr503, json } from '@/lib/http';

export const dynamic = 'force-dynamic';

/**
 * POST /admin/receipt: post the receipt for the current epoch now instead of waiting
 * for the boundary (demo and e2e). The contract accepts one receipt per epoch.
 */
export async function POST(req: Request): Promise<Response> {
  if (!adminOk(req)) return json(401, { error: 'unauthorized' });
  const gd = await guardOr503();
  if (gd instanceof Response) return gd;
  const epoch = gd.currentEpoch();
  try {
    const r = await gd.postReceipt(epoch);
    if (!r) return json(200, { epoch, posted: false, reason: 'no_usage' });
    pushFeed({ kind: 'receipt', text: `Receipt epoch ${epoch}: ${r.humans} humans, ${r.totalUnits} units`, tx: r.txHash });
    return json(200, { epoch, posted: true, ...r });
  } catch (e) {
    return json(502, { error: 'receipt_failed', detail: (e as Error).message.slice(0, 300) });
  }
}
