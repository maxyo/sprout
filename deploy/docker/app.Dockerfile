# Sprout application image. Configuration comes from CONFIG_FILE, defaulting
# to /opt/sprout/config.json.
#
# Build:   docker build -f deploy/docker/app.Dockerfile -t sprout-app:local .
# Run:     docker run --rm -v $PWD/config.json:/opt/sprout/config.json \
#                 sprout-app:local
#
# CLI workers run only in Docker and require access to a Docker daemon
# (mount /var/run/docker.sock or run privileged DinD) plus a configured
# LLM_RUNTIME_DOCKER_IMAGE.
ARG BASE_IMAGE=node:22-bookworm-slim
ARG DOCKER_CLI_IMAGE=docker:29.5.3-cli

FROM ${BASE_IMAGE} AS builder
WORKDIR /build
COPY package*.json ./
COPY packages ./packages
RUN --mount=type=cache,id=sprout-npm,target=/root/.npm,sharing=locked \
    npm ci --registry=https://registry.npmjs.org/ --prefer-offline --no-audit --fetch-retries=3 --fetch-timeout=60000
COPY web/package.json web/package-lock.json ./web/
RUN --mount=type=cache,id=sprout-npm,target=/root/.npm,sharing=locked \
    npm --prefix web ci --registry=https://registry.npmjs.org/ --prefer-offline --no-audit --fetch-retries=3 --fetch-timeout=60000
COPY tsconfig.json ./
COPY scripts/package-modules ./scripts/package-modules
COPY src ./src
COPY logo.svg ./
COPY web ./web
ARG APP_BUILD_NODE_OPTIONS=--max-old-space-size=4096
RUN NODE_OPTIONS="${APP_BUILD_NODE_OPTIONS}" npm run build \
 && npm prune --omit=dev \
 && npm run workflow:packages:prepare-runtime

FROM ${DOCKER_CLI_IMAGE} AS docker-cli

FROM ${BASE_IMAGE}
ARG APP_VERSION=
ARG APP_REVISION=
ARG APP_BUILD_TIME=
# Only the Docker CLI is needed for isolated agent runtimes: the app shells
# out to `docker run` against the HOST daemon via a mounted /var/run/docker.sock.
COPY --from=docker-cli /usr/local/bin/docker /usr/local/bin/docker
RUN set -eux; \
    apt-get update; \
    apt-get install -y --no-install-recommends \
        bash ca-certificates curl git procps ripgrep; \
    rm -rf /var/lib/apt/lists/*

RUN mkdir -p /opt/sprout
WORKDIR /opt/sprout

COPY --from=builder /build/dist ./dist
COPY --from=builder /build/node_modules ./node_modules
COPY --from=builder /build/packages/sdk ./packages/sdk
COPY --from=builder /build/package.json ./package.json
COPY agents ./agents
RUN mkdir -p /opt/sprout/data

ENV CONFIG_FILE=/opt/sprout/config.json
ENV APP_VERSION=${APP_VERSION}
ENV APP_REVISION=${APP_REVISION}
ENV APP_BUILD_TIME=${APP_BUILD_TIME}

CMD ["node", "dist/supervisor.js"]
