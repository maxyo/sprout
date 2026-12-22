#!/usr/bin/env bash
# Worker container entrypoint (docker runtime). The image is built with
# `USER node` (see worker.Dockerfile), so this script always starts as uid
# 1000 — Claude Code 2.x refuses --permission-mode bypassPermissions when
# EUID==0, and we don't need any root behaviour during the run anyway.
#
# CLI argv construction, MCP/auth materialization, cwd validation, and CLI
# execution live in `lib/worker-common.sh`.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

# The worker image keeps the library next to this script at
# /usr/local/bin/lib/worker-common.sh.
# shellcheck source=lib/worker-common.sh
source "${SCRIPT_DIR}/lib/worker-common.sh"

worker_main
