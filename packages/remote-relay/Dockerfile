FROM node:22-alpine AS build
WORKDIR /app

RUN corepack enable && corepack prepare pnpm@12.3.4 --activate

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages/shared/package.json packages/shared/
COPY packages/remote-protocol/package.json packages/remote-protocol/
COPY packages/remote-relay/package.json packages/remote-relay/

ENV ELECTRON_SKIP_BINARY_DOWNLOAD=1
RUN pnpm install --frozen-lockfile --filter @superagent/remote-relay...

COPY packages/shared packages/shared
COPY packages/remote-protocol packages/remote-protocol
COPY packages/remote-relay packages/remote-relay

RUN pnpm exec esbuild packages/remote-relay/src/cli.ts \
  --bundle --platform=node --target=node22 --format=esm \
  --external:ws --external:bufferutil --external:utf-8-validate \
  --outfile=/app/dist/relay-cli.mjs

FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production
ENV HOST=0.0.0.0
ENV PORT=8787

RUN addgroup -S relay && adduser -S relay -G relay
COPY --from=build /app/dist/relay-cli.mjs /app/relay-cli.mjs
COPY --from=build /app/packages/remote-relay/node_modules /app/node_modules

USER relay
EXPOSE 8787

HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
  CMD wget -qO- http://127.0.0.1:${PORT}/healthz | grep -q '"ok"' || exit 1

CMD ["node", "/app/relay-cli.mjs"]
