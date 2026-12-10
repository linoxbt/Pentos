# Build from the repository root: docker build -f services/relayer/Dockerfile .
FROM node:22-slim
WORKDIR /app
RUN corepack enable && corepack prepare pnpm@10.28.0 --activate
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages/shared/package.json packages/shared/
COPY packages/agent/package.json packages/agent/
COPY services/relayer/package.json services/relayer/
RUN pnpm install --frozen-lockfile --filter "@pentos/relayer..." --ignore-scripts
COPY packages/shared packages/shared
COPY packages/agent packages/agent
COPY services/relayer services/relayer
ENV NODE_ENV=production
WORKDIR /app/services/relayer
USER node
CMD ["node_modules/.bin/tsx", "src/index.ts"]
