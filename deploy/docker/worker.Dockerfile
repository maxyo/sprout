# Sprout isolated agent runtime image. Build context is the repository root:
#   docker build -f deploy/docker/worker.Dockerfile -t sprout-worker:local .
ARG MCPLS_BUILDER_IMAGE=rust:1.88-alpine
FROM ${MCPLS_BUILDER_IMAGE} AS mcpls-builder

ARG MCPLS_VERSION=0.3.7
ARG MCPLS_CARGO_REGISTRY_INDEX=
RUN apk add --no-cache musl-dev \
    && if [ -n "${MCPLS_CARGO_REGISTRY_INDEX}" ]; then export CARGO_REGISTRIES_CRATES_IO_INDEX="${MCPLS_CARGO_REGISTRY_INDEX}"; fi \
    && cargo install --locked --version "${MCPLS_VERSION}" mcpls \
    && mcpls --version

FROM node:22-bookworm-slim

RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        bash \
        ca-certificates \
        curl \
        git \
        openssh-client \
        ripgrep \
    && rm -rf /var/lib/apt/lists/*

ARG CODEX_NPM_PACKAGE=@openai/codex@0.164.0
ARG CLAUDE_NPM_PACKAGE=@anthropic-ai/claude-code
ARG CLAUDE_VERSION=2.1.310
ARG CLAUDE_AGENT_SDK_VERSION=0.3.310
ARG TYPESCRIPT_LSP_VERSION=7.0.2

RUN npm install -g "${CODEX_NPM_PACKAGE}" "typescript@${TYPESCRIPT_LSP_VERSION}"

COPY --from=mcpls-builder /usr/local/cargo/bin/mcpls /usr/local/bin/mcpls

COPY docker/claude-rg-wrapper.sh /usr/local/bin/rg
RUN test -x /usr/bin/rg \
    && chmod +x /usr/local/bin/rg \
    && npm install -g "${CLAUDE_NPM_PACKAGE}@${CLAUDE_VERSION}" \
    && npm install \
       --prefix /usr/local/lib/sprout-claude-agent-sdk \
       --omit=optional \
       --omit=peer \
       --no-package-lock \
       "@anthropic-ai/claude-agent-sdk@${CLAUDE_AGENT_SDK_VERSION}" \
    && test -z "$(find /usr/local/lib/sprout-claude-agent-sdk/node_modules/@anthropic-ai \
       -mindepth 1 -maxdepth 1 -type d -name 'claude-agent-sdk-*' -print -quit)" \
    && node -e 'const p=require(process.argv[1]); if (p.version !== process.argv[2] || p.claudeCodeVersion !== process.argv[3]) process.exit(1)' \
       /usr/local/lib/sprout-claude-agent-sdk/node_modules/@anthropic-ai/claude-agent-sdk/package.json \
       "${CLAUDE_AGENT_SDK_VERSION}" "${CLAUDE_VERSION}" \
    && NODE_PATH=/usr/local/lib/sprout-claude-agent-sdk/node_modules \
       node -e 'const {createRequire}=require("node:module"); const {pathToFileURL}=require("node:url"); const entry=createRequire(process.cwd()+"/").resolve("@anthropic-ai/claude-agent-sdk"); import(pathToFileURL(entry).href).then((sdk)=>{if(typeof sdk.forkSession!=="function")process.exit(1)})'

RUN install -d /tmp/sprout-codex-capability-schema \
    && codex app-server generate-json-schema --experimental --out /tmp/sprout-codex-capability-schema \
    && grep -R -F -q '"thread/fork"' /tmp/sprout-codex-capability-schema \
    && rm -rf -- /tmp/sprout-codex-capability-schema

RUN install -d -o node -g node /workspace

# Anchor for the shared cross-session npm cache volume. Docker seeds a freshly created
# named volume from this directory, so its node:node ownership is what makes the mount
# writable for the unprivileged storage processor.
RUN install -d -o node -g node /npm-cache

USER node
WORKDIR /workspace

COPY --chown=node:node docker/docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh
COPY --chown=node:node docker/storage-processor-entrypoint.sh /usr/local/bin/storage-processor-entrypoint.sh
COPY --chown=node:node docker/workspace-inspection.mjs /usr/local/bin/workspace-inspection.mjs
COPY --chown=node:node docker/workspace-diff.mjs /usr/local/bin/workspace-diff.mjs
COPY --chown=node:node docker/project-check.mjs /usr/local/bin/project-check.mjs
COPY --chown=node:node docker/lib/worker-common.sh /usr/local/bin/lib/worker-common.sh
COPY --chown=node:node docker/codex-thread-fork.mjs /usr/local/bin/codex-thread-fork.mjs
COPY --chown=node:node docker/claude-session-fork.mjs /usr/local/bin/claude-session-fork.mjs
COPY --chown=node:node docker/mcp-stdio-bridge.mjs /usr/local/bin/mcp-stdio-bridge.mjs
COPY --chown=node:node docker/egress-forwarder.mjs /usr/local/bin/egress-forwarder.mjs
COPY --chown=node:node docker/generate-mcpls-config.mjs /usr/local/bin/generate-mcpls-config.mjs
COPY --chown=node:node docker/generate-codex-config.mjs /usr/local/bin/generate-codex-config.mjs
COPY --chown=node:node docker/generate-claude-mcp-config.mjs /usr/local/bin/generate-claude-mcp-config.mjs

RUN chmod +x /usr/local/bin/docker-entrypoint.sh \
    /usr/local/bin/storage-processor-entrypoint.sh \
    /usr/local/bin/workspace-inspection.mjs \
    /usr/local/bin/workspace-diff.mjs \
    /usr/local/bin/project-check.mjs \
    /usr/local/bin/codex-thread-fork.mjs \
    /usr/local/bin/claude-session-fork.mjs \
    /usr/local/bin/mcp-stdio-bridge.mjs \
    /usr/local/bin/egress-forwarder.mjs \
    /usr/local/bin/generate-mcpls-config.mjs \
    /usr/local/bin/generate-codex-config.mjs \
    /usr/local/bin/generate-claude-mcp-config.mjs

RUN install -d -m 700 $HOME/.codex
RUN install -d -m 700 $HOME/.claude
RUN install -d -m 700 $HOME/.ssh \
    && printf "Host *\n    StrictHostKeyChecking no\n" > $HOME/.ssh/config \
    && chmod 600 $HOME/.ssh/config

ENTRYPOINT ["/usr/local/bin/docker-entrypoint.sh"]
