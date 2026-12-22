# The sprout-memory benchmark image: `sprout:eval` with a second copy-over-src layer.
#
# The copy ORDER is the whole contract of this file: production `src/` first, then the
# eval overlay, then the bench overlay. Each layer may shadow a file of the layer under
# it by path, and only in that direction — which is how
# `benchmarks/sprout-memory/overlay/src/features/memory/memory-bindings.ts` replaces the
# production DI bindings with fault-injecting ones without patching `MemoryModule`.
#
# Nothing here changes a production default anywhere outside this image: the overlay
# sources are copied only by this Dockerfile, and the extra ENV below is set only on the
# final stage of this image.
ARG BASE_IMAGE=node:22-bookworm-slim
ARG EVAL_IMAGE=sprout:eval

FROM ${BASE_IMAGE} AS builder
ARG EVAL_NPM_REGISTRY=https://registry.npmjs.org/
WORKDIR /build
RUN apt-get update \
    && apt-get install -y --no-install-recommends python3 make g++ \
    && rm -rf /var/lib/apt/lists/*
COPY package*.json ./
COPY packages ./packages
RUN --mount=type=cache,target=/root/.npm NODE_OPTIONS=--dns-result-order=ipv4first \
    npm ci --registry="${EVAL_NPM_REGISTRY}" \
    --fetch-retries=5 --fetch-retry-mintimeout=20000 \
    --fetch-retry-maxtimeout=120000 --fetch-timeout=300000 --maxsockets=4
COPY tsconfig.json ./
COPY scripts/package-modules ./scripts/package-modules
COPY src ./src
COPY test/eval/overlay/src ./test/eval/overlay/src
COPY benchmarks/sprout-memory/overlay/src ./benchmarks/sprout-memory/overlay/src
RUN cp -R test/eval/overlay/src/. src/ \
    && cp -R benchmarks/sprout-memory/overlay/src/. src/ \
    && npm run build:server \
    && npm prune --omit=dev \
    && npm run workflow:packages:prepare-runtime

FROM ${EVAL_IMAGE}
ARG EVAL_IMAGE
LABEL from="${EVAL_IMAGE}"
LABEL variant="sprout-memory"

WORKDIR /opt/sprout
COPY --from=builder /build/dist ./dist
COPY --from=builder /build/node_modules ./node_modules
COPY --from=builder /build/packages ./packages
# Policy-specific agents only. Ordinary cases intentionally use the production assistant
# already present in the base image, so the measured subject follows the real system.
COPY benchmarks/sprout-memory/overlay/agents/. ./agents/
# The four memory tools mark their params and responses private, so without this the
# benchmark cannot see what an agent recalled or remembered from the tool call log.
ENV MCP_TOOL_CALL_LOGGING_INCLUDE_PRIVATE_PAYLOADS=true
# CMD, CONFIG_FILE, NODE_ENV, PATH and the user are inherited from the eval image.
