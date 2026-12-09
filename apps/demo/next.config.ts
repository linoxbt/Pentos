import type { NextConfig } from 'next';

const originOf = (u: string | undefined): string | null => {
  try {
    return u ? new URL(u.trim()).origin : null;
  } catch {
    return null;
  }
};

/**
 * Content-Security-Policy for every route. The console talks to the chain RPC/REST, the
 * attestor and the configured services straight from the browser, so those origins (all
 * NEXT_PUBLIC_*, baked in at build time) are allowed in connect-src, with ws(s) for the RPC.
 * Next's App Router hydrates with inline scripts, hence 'unsafe-inline' (no nonce); dev
 * mode also needs 'unsafe-eval' and the HMR websocket.
 */
export function buildCsp(env: Record<string, string | undefined> = process.env, dev = env.NODE_ENV !== 'production'): string {
  const connect = new Set<string>(["'self'"]);
  const add = (u: string | undefined) => {
    const o = originOf(u);
    if (o) connect.add(o);
  };
  add(env.NEXT_PUBLIC_PENTOS_RPC);
  add(env.NEXT_PUBLIC_PENTOS_REST);
  add(env.NEXT_PUBLIC_PENTOS_ATTESTOR_URL);
  for (const s of (env.NEXT_PUBLIC_PENTOS_SERVICES ?? '').split(',')) add(s);
  const rpc = originOf(env.NEXT_PUBLIC_PENTOS_RPC);
  if (rpc) connect.add(rpc.replace(/^http/, 'ws'));
  for (const extra of (env.PENTOS_CSP_CONNECT_EXTRA ?? '').split(/[\s,]+/)) add(extra);
  if (dev) connect.add('ws:').add('wss:');
  return [
    "default-src 'self'",
    `script-src 'self' 'unsafe-inline'${dev ? " 'unsafe-eval'" : ''}`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    `connect-src ${[...connect].join(' ')}`,
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join('; ');
}

export const SECURITY_HEADERS = (env: Record<string, string | undefined> = process.env) => [
  { key: 'Content-Security-Policy', value: buildCsp(env) },
  { key: 'X-Frame-Options', value: 'DENY' },
  { key: 'X-Content-Type-Options', value: 'nosniff' },
  { key: 'Referrer-Policy', value: 'no-referrer' },
  { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=(), payment=(), usb=(), browsing-topics=()' },
];

const config: NextConfig = {
  transpilePackages: ['@pentos/shared', '@pentos/gateway'],
  // ioredis / upstash are loaded lazily by the gateway store
  serverExternalPackages: ['ioredis', '@upstash/redis'],
  reactStrictMode: true,
  poweredByHeader: false,
  async headers() {
    // API routes keep the CORS headers they set themselves; these only add protections
    return [{ source: '/:path*', headers: SECURITY_HEADERS() }];
  },
};

export default config;
