ARG BASE_IMAGE=sprout:eval
FROM ${BASE_IMAGE}

ARG JUDGE_BUNDLE_SHA256
LABEL sprout.longmemeval.judge-bundle-sha256="${JUDGE_BUNDLE_SHA256}"

ENV MCP_TOOL_CALL_LOGGING_INCLUDE_PRIVATE_PAYLOADS=true

COPY benchmarks/longmemeval/agents/. /opt/sprout/agents/
COPY benchmarks/longmemeval/runtime/auth-proxy-core.cjs /opt/sprout/longmemeval/auth-proxy-core.cjs
COPY benchmarks/longmemeval/runtime/auth-proxy.mjs /opt/sprout/longmemeval/auth-proxy.mjs
COPY benchmarks/longmemeval/runtime/verify-judge-bundle.mjs /opt/sprout/longmemeval/verify-judge-bundle.mjs
RUN node /opt/sprout/longmemeval/verify-judge-bundle.mjs "${JUDGE_BUNDLE_SHA256}" \
    && rm /opt/sprout/longmemeval/verify-judge-bundle.mjs

CMD ["node", "/opt/sprout/longmemeval/auth-proxy.mjs"]
