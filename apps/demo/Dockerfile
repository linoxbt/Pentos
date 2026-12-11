# The Pentos web app as a long-running server (Railway). Build from the repository root:
#   docker build -f apps/demo/Dockerfile .
# Unlike a serverless host, this process stays up, so the TicketDrop gateway keeps its websocket
# subscription to the chain open and revocations reach it in about a second.
FROM node:22-slim
WORKDIR /app
RUN corepack enable && corepack prepare pnpm@10.28.0 --activate
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages/shared/package.json packages/shared/
COPY packages/agent/package.json packages/agent/
COPY packages/gateway/package.json packages/gateway/
COPY packages/mcp/package.json packages/mcp/
COPY apps/demo/package.json apps/demo/
RUN pnpm install --frozen-lockfile --filter "@pentos/demo..." --ignore-scripts
COPY packages packages
COPY deployments deployments
COPY apps/demo apps/demo

# NEXT_PUBLIC_* values are inlined into the browser bundle at build time, so they must be build
# arguments (Railway passes service variables to declared ARGs).
ARG NEXT_PUBLIC_PENTOS_CHAIN_ID
ARG NEXT_PUBLIC_PENTOS_RPC
ARG NEXT_PUBLIC_PENTOS_REST
ARG NEXT_PUBLIC_PENTOS_PREFIX
ARG NEXT_PUBLIC_PENTOS_DENOM
ARG NEXT_PUBLIC_PENTOS_MEC_DECIMALS
ARG NEXT_PUBLIC_PENTOS_GAS_PRICE
ARG NEXT_PUBLIC_PENTOS_MIN_FEE
ARG NEXT_PUBLIC_PENTOS_CONTRACT
ARG NEXT_PUBLIC_PENTOS_ATTESTOR_URL
ARG NEXT_PUBLIC_PENTOS_SERVICES
ARG NEXT_PUBLIC_PENTOS_EXPLORER_TX
ARG PENTOS_CSP_CONNECT_EXTRA
ENV NEXT_TELEMETRY_DISABLED=1
WORKDIR /app/apps/demo
RUN pnpm build && chown -R node:node .next

ENV NODE_ENV=production
USER node
# Railway sets PORT
CMD ["sh", "-c", "exec node_modules/.bin/next start -H 0.0.0.0 -p ${PORT:-3000}"]
