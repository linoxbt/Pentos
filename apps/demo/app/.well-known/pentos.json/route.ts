import { discovery } from '@/lib/demo';
import { json } from '@/lib/http';

export const dynamic = 'force-dynamic';

/** Discovery (spec 11.9). Served from the policy even before a chain is configured. */
export async function GET(): Promise<Response> {
  return json(200, await discovery(), { 'access-control-allow-origin': '*', 'cache-control': 'no-store' });
}
