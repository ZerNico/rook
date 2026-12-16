# Docker's official Node image, served from AWS's public mirror of Docker Hub
# and pinned by digest. Shared CI runners often get refused by Docker Hub, and
# the digest guarantees the same image whichever registry serves it.
FROM public.ecr.aws/docker/library/node:24-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8 AS base
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates \
    && rm -rf /var/lib/apt/lists/*

FROM base AS workspace
RUN npm install -g pnpm@11.20.0
COPY LICENSE THIRD_PARTY_NOTICES.md package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json vite.config.ts ./
COPY apps/cli/package.json ./apps/cli/
COPY apps/server/package.json ./apps/server/
COPY packages/core/package.json ./packages/core/
COPY packages/api/package.json ./packages/api/
COPY packages/github/package.json ./packages/github/
COPY packages/reviewer/package.json ./packages/reviewer/

FROM workspace AS build
COPY apps/web/package.json ./apps/web/
RUN --mount=type=cache,id=rook-pnpm,target=/pnpm/store \
    pnpm install --store-dir=/pnpm/store --frozen-lockfile --ignore-scripts
COPY packages/core/ ./packages/core/
COPY packages/api/ ./packages/api/
COPY apps/web/ ./apps/web/
# Public build metadata only; never supply secrets as build arguments.
ARG ROOK_BUILD_REPOSITORY
ARG ROOK_BUILD_REVISION
ARG ROOK_BUILD_CHANNEL
RUN pnpm build
COPY packages/github/src/ ./packages/github/src/
COPY packages/reviewer/src/ ./packages/reviewer/src/
COPY apps/server/src/ ./apps/server/src/
COPY apps/cli/src/ ./apps/cli/src/
COPY tsconfig.json ./
RUN pnpm exec vp pack --fail-on-warn

FROM workspace AS backend
RUN --mount=type=cache,id=rook-pnpm,target=/pnpm/store \
    pnpm install --store-dir=/pnpm/store --prod --frozen-lockfile --ignore-scripts
COPY apps/server/auth-migrations/ ./apps/server/auth-migrations/
COPY apps/server/drizzle/ ./apps/server/drizzle/

FROM base AS runtime
ENV NODE_ENV=production ROOK_DATA_DIR=/data ROOK_HOST=0.0.0.0 ROOK_PORT=3000
RUN mkdir -p /data && chown node:node /data && chmod 700 /data
COPY LICENSE THIRD_PARTY_NOTICES.md ./
COPY --from=backend /app/node_modules ./node_modules
COPY --from=backend /app/packages ./packages
COPY --from=backend /app/apps/server ./apps/server
COPY --from=backend /app/apps/cli ./apps/cli
COPY --from=build /app/dist/ ./
COPY --from=build /app/apps/web/dist ./apps/web/dist
USER node
# Check that the packed entry points resolve with only production dependencies.
RUN --network=none node apps/cli/src/main.mjs --help > /dev/null \
    && node --input-type=module -e "await import('./apps/server/src/server.mjs'); await import('./apps/server/src/engines.mjs')"
VOLUME ["/data"]
EXPOSE 3000
CMD ["node", "apps/server/src/main.mjs"]
