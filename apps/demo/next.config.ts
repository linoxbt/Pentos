import type { NextConfig } from 'next';

const config: NextConfig = {
  transpilePackages: ['@pentos/shared', '@pentos/gateway'],
  // ioredis / upstash are loaded lazily by the gateway store
  serverExternalPackages: ['ioredis', '@upstash/redis'],
  reactStrictMode: true,
  poweredByHeader: false,
};

export default config;
