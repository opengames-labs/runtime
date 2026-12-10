FROM --platform=$BUILDPLATFORM node:26-slim AS build

WORKDIR /workspace
ENV CI=true

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./

RUN npm install --global --no-fund --no-audit "$(node -p "require('./package.json').packageManager")"

RUN --mount=type=cache,id=opengames-pnpm-store,target=/pnpm/store \
    pnpm config set store-dir /pnpm/store && \
    pnpm install --frozen-lockfile

COPY tsconfig.json tsconfig.build.json ./
COPY src src

RUN pnpm run build

RUN --mount=type=cache,id=opengames-pnpm-store,target=/pnpm/store \
    pnpm prune --prod && \
    chmod -R a-w,a+rX /workspace/package.json /workspace/node_modules /workspace/dist && \
    mkdir -p /var/cache/opengames-runtime

FROM node:26-slim AS runtime

LABEL org.opencontainers.image.source="https://github.com/opengames-labs/runtime" \
      org.opencontainers.image.licenses="AGPL-3.0"

ENV NODE_ENV=production \
    PORT=6491 \
    GAME_PORT=6492 \
    TMPDIR=/tmp \
    PLUGIN_CACHE_DIR=/var/cache/opengames-runtime

COPY --from=build --chown=0:0 /workspace/package.json /app/package.json
COPY --from=build --chown=0:0 /workspace/node_modules /app/node_modules
COPY --from=build --chown=0:0 /workspace/dist /app/dist
COPY --from=build --chown=65532:65532 /var/cache/opengames-runtime /var/cache/opengames-runtime

WORKDIR /app
USER 65532:65532

EXPOSE 6491 6492

HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + (process.env.PORT || 6491) + '/healthz').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"]

CMD ["node", "dist/index.js"]
