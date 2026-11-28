FROM node:24-slim AS builder
WORKDIR /app

RUN corepack enable && corepack prepare pnpm@10.32.1 --activate

COPY package.json pnpm-workspace.yaml pnpm-lock.yaml tsconfig.base.json ./
COPY packages/protocol/package.json packages/protocol/
COPY packages/core/package.json packages/core/
COPY packages/sensors/package.json packages/sensors/
COPY packages/providers/package.json packages/providers/
COPY apps/server/package.json apps/server/
COPY apps/web/package.json apps/web/
COPY adapters/telegram/package.json adapters/telegram/

RUN pnpm install --frozen-lockfile --filter @life-agent/server... --filter @life-agent/web...

COPY packages ./packages
COPY apps/server ./apps/server
COPY apps/web ./apps/web
COPY adapters/telegram ./adapters/telegram

RUN pnpm --filter @life-agent/protocol build \
 && pnpm --filter @life-agent/providers build \
 && pnpm --filter @life-agent/sensors build \
 && pnpm --filter @life-agent/core build \
 && pnpm --filter @life-agent/web build \
 && pnpm --filter @life-agent/server build

FROM node:24-slim AS runner
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates && rm -rf /var/lib/apt/lists/*

ENV NODE_ENV=production
ENV LIFE_AGENT_HOST=0.0.0.0
ENV LIFE_AGENT_PORT=8787
ENV VAULT_PATH=/vault
ENV LIFE_AGENT_DATA_DIR=/data

COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/packages ./packages
COPY --from=builder /app/apps/server ./apps/server
COPY --from=builder /app/apps/web/dist ./apps/web/dist

VOLUME ["/vault", "/data"]
EXPOSE 8787

CMD ["node", "apps/server/dist/index.js"]
