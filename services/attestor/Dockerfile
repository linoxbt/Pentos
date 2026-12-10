# Build from the repository root: docker build -f services/attestor/Dockerfile .
FROM node:22-slim
WORKDIR /app
RUN corepack enable && corepack prepare pnpm@10.28.0 --activate
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages/shared/package.json packages/shared/
COPY packages/agent/package.json packages/agent/
COPY services/attestor/package.json services/attestor/
RUN pnpm install --frozen-lockfile --filter "@pentos/attestor..." --ignore-scripts
COPY packages/shared packages/shared
COPY packages/agent packages/agent
COPY services/attestor services/attestor
ENV NODE_ENV=production
WORKDIR /app/services/attestor
USER node
CMD ["node_modules/.bin/tsx", "src/index.ts"]
