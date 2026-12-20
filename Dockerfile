# use the official Bun image
# see all versions at https://hub.docker.com/r/oven/bun/tags
FROM oven/bun:1 AS base
WORKDIR /usr/src/app

# install dev dependencies for building
FROM base AS install-dev
COPY package.json bun.lock ./
RUN --mount=type=cache,id=bun,target=/root/.bun/install/cache,sharing=locked \
    bun install --frozen-lockfile

# install production dependencies only
FROM base AS install-prod
COPY package.json bun.lock ./
RUN --mount=type=cache,id=bun,target=/root/.bun/install/cache,sharing=locked \
    bun install --frozen-lockfile --production

# build the app; copy inputs from least to most frequently changed
FROM base AS build
ENV NODE_ENV=production
COPY --from=install-dev /usr/src/app/node_modules node_modules
COPY package.json tsconfig.json vite.config.ts ./
COPY static static
COPY src src
RUN bun --bun run build

# copy static layers before build output so code changes only replace build/
FROM base AS release
ENV NODE_ENV=production \
    NODE_EXTRA_CA_CERTS=./certs/phivolcs-dost-gov-ph-chain.pem
RUN mkdir -p /usr/src/app/data && chown bun:bun /usr/src/app/data
COPY ./certs/phivolcs-dost-gov-ph-chain.pem ./certs/
COPY --from=install-prod /usr/src/app/node_modules node_modules
COPY --from=install-prod /usr/src/app/package.json ./
COPY --from=build /usr/src/app/build build

USER bun
EXPOSE 3000/tcp
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
    CMD bun -e "fetch('http://127.0.0.1:' + (process.env.PORT ?? 3000) + '/api/health').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"
CMD [ "bun", "run", "build/index.js" ]
