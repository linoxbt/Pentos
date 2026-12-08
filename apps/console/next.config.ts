import type { NextConfig } from 'next';

const config: NextConfig = {
  // @pentos/shared ships TypeScript source
  transpilePackages: ['@pentos/shared'],
  reactStrictMode: true,
  poweredByHeader: false,
  // PENTOS_STATIC_EXPORT=1 writes a static site to out/ (every page is client-side), e.g. for Netlify
  ...(process.env.PENTOS_STATIC_EXPORT === '1' ? { output: 'export' as const, trailingSlash: true } : {}),
};

export default config;
