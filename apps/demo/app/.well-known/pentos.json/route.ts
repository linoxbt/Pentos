import { json, guardOr503 } from '@/lib/http';

export const dynamic = 'force-dynamic';

export async function GET(): Promise<Response> {
  const gd = await guardOr503();
  if (gd instanceof Response) return gd;
  return json(200, gd.discovery(), { 'access-control-allow-origin': '*' });
}
