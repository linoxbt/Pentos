import type { NextConfig } from 'next';

const config: NextConfig = {
  // @pentos/shared ships TypeScript source
  transpilePackages: ['@pentos/shared'],
  reactStrictMode: true,
  poweredByHeader: false,
};

export default config;
