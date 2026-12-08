import { snapshot } from '@/lib/demo';
import { json } from '@/lib/http';

export const dynamic = 'force-dynamic';

export async function GET(): Promise<Response> {
  return json(200, await snapshot(), { 'cache-control': 'no-store' });
}
