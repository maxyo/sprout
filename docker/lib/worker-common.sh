#!/usr/bin/env bash
# Shared worker pipeline. Sourced by `docker-entrypoint.sh` and run as `node`
# from the worker image's USER directive.
#
# This file MUST NOT exit or run code at source time — it only defines
# functions. The caller invokes `worker_main` after sourcing.

set -euo pipefail

# Helpers reused by both entrypoints.
worker_fatal() {
  echo "$1" >&4
  exit 1
}

worker_run_quiet() {
  "$@" >/dev/null 2>&1
}

worker_load_file_env() {
  local keys="${SPROUT_FILE_ENV_KEYS:-}"
  if [[ -z "${keys}" ]]; then
    return 0
  fi

  local IFS=','
  local key
  for key in ${keys}; do
    if [[ -z "${key}" ]]; then
      continue
    fi
    if [[ ! "${key}" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]]; then
      worker_fatal "Invalid file env key: ${key}"
    fi
    local file_name="${key}__FILE"
    local file_path="${!file_name:-}"
    if [[ -z "${file_path}" ]]; then
      worker_fatal "Missing file env value: ${file_name}"
    fi
    local expected_file_path="/tmp/sprout-secret-env/${key}.value"
    if [[ "${file_path}" != "${expected_file_path}" \
      || -L "${file_path}" \
      || ! -f "${file_path}" \
      || -L "/tmp/sprout-secret-env" \
      || ! -d "/tmp/sprout-secret-env" ]]; then
      worker_fatal "Invalid file env path"
    fi
    local value
    if ! IFS= read -r -d '' value < <(cat "${file_path}" 2>/dev/null && printf '\0'); then
      worker_fatal "Failed to read file env value: ${file_name}"
    fi
    if ! rm -- "${file_path}" || [[ -e "${file_path}" || -L "${file_path}" ]]; then
      worker_fatal "Failed to remove file env value"
    fi
    printf -v "${key}" '%s' "${value}"
    export "${key}"
    unset "${file_name}"
  done
  unset SPROUT_FILE_ENV_KEYS
}

worker_decode_base64_env() {
  local keys="${SPROUT_BASE64_ENV_KEYS:-}"
  if [[ -z "${keys}" ]]; then
    return 0
  fi

  local IFS=','
  local key
  for key in ${keys}; do
    if [[ -z "${key}" ]]; then
      continue
    fi
    if [[ ! "${key}" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]]; then
      worker_fatal "Invalid base64 env key: ${key}"
    fi
    local encoded_name="${key}__BASE64"
    local encoded="${!encoded_name:-}"
    if [[ -z "${encoded}" ]]; then
      worker_fatal "Missing base64 env value: ${encoded_name}"
    fi
    encoded="$(printf '%s' "${encoded}" | tr -d '[:space:]')"
    case $((${#encoded} % 4)) in
      0) ;;
      2) encoded="${encoded}==" ;;
      3) encoded="${encoded}=" ;;
      *) worker_fatal "Failed to decode base64 env value: ${encoded_name}" ;;
    esac
    local decoded
    if ! IFS= read -r -d '' decoded < <(printf '%s' "${encoded}" | base64 -d 2>/dev/null && printf '\0'); then
      worker_fatal "Failed to decode base64 env value: ${encoded_name}"
    fi
    printf -v "${key}" '%s' "${decoded}"
    export "${key}"
    unset "${encoded_name}"
  done
  unset SPROUT_BASE64_ENV_KEYS
}

worker_validate_worker_command() {
  if [[ -z "${WORKER_COMMAND:-}" ]]; then
    return 0
  fi

  if [[ "${WORKER_COMMAND}" == *$'\n'* || "${WORKER_COMMAND}" == *$'\r'* ]]; then
    worker_fatal "Invalid WORKER_COMMAND: newlines are not allowed"
  fi
  if [[ ! "${WORKER_COMMAND}" =~ ^[A-Za-z0-9_@%+=:,./[:space:]-]+$ ]]; then
    worker_fatal "Invalid WORKER_COMMAND: shell metacharacters are not allowed"
  fi

  local executable="${WORKER_COMMAND%%[[:space:]]*}"
  if [[ -z "${executable}" ]]; then
    worker_fatal "Invalid WORKER_COMMAND: missing executable"
  fi
  case "${executable##*/}" in
    codex|claude) ;;
    *) worker_fatal "Invalid WORKER_COMMAND executable: ${executable}" ;;
  esac
}

worker_validate_session_mode() {
  local mode="${LLM_SESSION_MODE:-}"
  case "${mode}" in
    ""|disabled|fresh)
      if [[ -n "${LLM_SESSION_ID:-}" ]]; then
        worker_fatal "Invalid CLI session request: ${mode:-fresh} mode cannot name a source session"
      fi
      ;;
    branch)
      if [[ -z "${LLM_SESSION_ID:-}" ]]; then
        worker_fatal "Invalid CLI session request: ${mode} mode requires a source session"
      fi
      ;;
    *)
      worker_fatal "Invalid LLM_SESSION_MODE: expected disabled|fresh|branch"
      ;;
  esac
}

# Build the CLI argv (codex/claude) based on env. Exports USE_EXEC_ARRAY and
# the global array EXEC_ARGS so the caller can launch it from the configured cwd.
worker_build_exec_args() {
  USE_EXEC_ARRAY="false"
  EXEC_ARGS=()
  unset CODEX_STDIN_PROMPT

  worker_validate_session_mode

  if [[ -n "${WORKER_COMMAND:-}" ]]; then
    worker_validate_worker_command
    return 0
  fi

  if [[ -z "${LLM_PROVIDER:-}" ]]; then
    worker_fatal "Either WORKER_COMMAND or LLM_PROVIDER must be set"
  fi

  USE_EXEC_ARRAY="true"
  case "${LLM_PROVIDER}" in
    codex)
      EXEC_ARGS=(codex exec -c 'web_search="disabled"' --disable image_generation --json --skip-git-repo-check --dangerously-bypass-approvals-and-sandbox)
      if [[ -n "${LLM_RESPONSE_SCHEMA:-}" ]]; then
        local schema_file="${TMPDIR:-/tmp}/response-schema-$$.json"
        printf '%s' "${LLM_RESPONSE_SCHEMA}" > "${schema_file}"
        EXEC_ARGS+=(--output-schema "${schema_file}")
      fi
      if [[ -n "${LLM_SESSION_ID:-}" ]]; then
        EXEC_ARGS+=(resume "${LLM_SESSION_ID}")
      fi
      local codex_prompt
      codex_prompt="$(worker_build_codex_prompt)"
      if [[ -n "${codex_prompt}" ]]; then
        CODEX_STDIN_PROMPT="${codex_prompt}"
        EXEC_ARGS+=("-")
      fi
      ;;
    claude)
      EXEC_ARGS=(claude --output-format stream-json --verbose)
      if [[ -n "${CLAUDE_MODEL:-}" ]]; then
        EXEC_ARGS+=(--model "${CLAUDE_MODEL}")
      fi
      # `worker_materialize_auth` writes this file; the helper's own shell expands CLAUDE_HOME.
      EXEC_ARGS+=(--settings '{"apiKeyHelper":"cat \"${CLAUDE_HOME}/sprout-api-key\""}')
      # NOTE: do NOT add --bare. `apiKeyHelper` works with it, but it also skips the
      # repository's CLAUDE.md and leaves only the Bash and file tools.
      EXEC_ARGS+=(--permission-mode bypassPermissions)
      EXEC_ARGS+=(--max-budget-usd 5)
      if [[ "${MCP_ENABLED:-false}" == "true" ]]; then
        local claude_mcp_config_path="${CLAUDE_MCP_CONFIG_PATH:-}"
        if [[ -z "${claude_mcp_config_path}" ]]; then
          local claude_config_home="${CLAUDE_HOME:-${HOME:-/home/node}/.claude}"
          claude_mcp_config_path="${claude_config_home}/sprout-mcp.json"
        fi
        CLAUDE_MCP_CONFIG_PATH="${claude_mcp_config_path}"
        export CLAUDE_MCP_CONFIG_PATH
        EXEC_ARGS+=(--mcp-config "${CLAUDE_MCP_CONFIG_PATH}")
        EXEC_ARGS+=(--strict-mcp-config)
      fi
      # Apply the resolved AgentConfig identity on every run, including forked
      # sessions. It is the complete behavioural spec, so it replaces Claude
      # Code's default system prompt.
      local claude_system_prompt
      claude_system_prompt="$(worker_build_system_prompt)"
      if [[ -n "${claude_system_prompt}" ]]; then
        EXEC_ARGS+=(--system-prompt "${claude_system_prompt}")
      fi
      if [[ "${MCP_ENABLED:-false}" == "true" ]]; then
        local claude_disallowed_tools="WebFetch,WebSearch"
        if [[ "${LLM_RESTRICT_NATIVE_TOOLS:-}" == "1" ]]; then
          claude_disallowed_tools="Bash,BashOutput,KillBash,Edit,MultiEdit,Write,NotebookEdit,NotebookRead,Read,Grep,Glob,LS,WebFetch,WebSearch,Task,TodoRead,TodoWrite,ExitPlanMode"
        fi
        if [[ "${MCPLS_ENABLED:-false}" == "true" ]]; then
          claude_disallowed_tools="${claude_disallowed_tools},mcp__mcpls__rename_symbol,mcp__mcpls__format_document,mcp__mcpls__get_completions,mcp__mcpls__get_code_actions,mcp__mcpls__get_incoming_calls,mcp__mcpls__get_outgoing_calls,mcp__mcpls__get_server_logs,mcp__mcpls__get_server_messages,mcp__mcpls__get_signature_help,mcp__mcpls__get_inlay_hints"
        fi
        EXEC_ARGS+=(--disallowedTools "${claude_disallowed_tools}")
      elif [[ "${LLM_RESTRICT_NATIVE_TOOLS:-}" == "1" ]]; then
        EXEC_ARGS+=(--tools "")
      else
        EXEC_ARGS+=(--disallowedTools "WebFetch,WebSearch")
      fi
      if [[ -n "${LLM_RESPONSE_SCHEMA:-}" ]]; then
        EXEC_ARGS+=(--json-schema "${LLM_RESPONSE_SCHEMA}")
      fi
      if [[ -n "${LLM_PROMPT:-}" ]]; then
        EXEC_ARGS+=(-p "${LLM_PROMPT}")
      fi
      ;;
    *)
      worker_fatal "Unknown LLM_PROVIDER: ${LLM_PROVIDER}"
      ;;
  esac
}

worker_fork_codex_session() {
  if [[ "${LLM_PROVIDER:-}" != "codex" || "${LLM_SESSION_MODE:-}" != "branch" ]]; then
    return 0
  fi
  if [[ "${USE_EXEC_ARRAY:-false}" != "true" ]]; then
    worker_fatal "Codex session fork requires the fixed worker protocol"
  fi
  local source_session_id="${LLM_SESSION_ID:-}"
  if [[ -z "${source_session_id}" ]]; then
    worker_fatal "Codex session fork requires a source session"
  fi
  local scripts_dir="${SCRIPTS_DIR:-}"
  if [[ -z "${scripts_dir}" ]]; then
    local worker_lib_dir
    if ! worker_lib_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"; then
      worker_fatal "Codex session fork helper directory is unavailable"
    fi
    scripts_dir="$(dirname -- "${worker_lib_dir}")"
  fi
  local fork_helper="${scripts_dir}/codex-thread-fork.mjs"
  if [[ ! -f "${fork_helper}" ]]; then
    worker_fatal "Codex session fork helper is unavailable"
  fi
  local child_session_id
  if ! child_session_id="$(node "${fork_helper}" "${source_session_id}")"; then
    worker_fatal "Codex session fork failed"
  fi
  child_session_id="$(printf '%s' "${child_session_id}" | tr -d '\r\n')"
  if [[ ! "${child_session_id}" =~ ^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$ || "${child_session_id}" == "${source_session_id}" ]]; then
    worker_fatal "Codex session fork returned an invalid child session"
  fi
  local replaced="false"
  local index
  for ((index = 0; index < ${#EXEC_ARGS[@]}; index += 1)); do
    if [[ "${EXEC_ARGS[$index]}" == "${source_session_id}" ]]; then
      EXEC_ARGS[$index]="${child_session_id}"
      replaced="true"
      break
    fi
  done
  if [[ "${replaced}" != "true" ]]; then
    worker_fatal "Codex session fork could not bind the child session"
  fi
  unset LLM_SESSION_ID
}

worker_fork_claude_session() {
  if [[ "${LLM_PROVIDER:-}" != "claude" || "${LLM_SESSION_MODE:-}" != "branch" ]]; then
    return 0
  fi
  if [[ "${USE_EXEC_ARRAY:-false}" != "true" ]]; then
    worker_fatal "Claude session fork requires the fixed worker protocol"
  fi
  local source_session_id="${LLM_SESSION_ID:-}"
  if [[ -z "${source_session_id}" ]]; then
    worker_fatal "Claude session fork requires a source session"
  fi
  local scripts_dir="${SCRIPTS_DIR:-}"
  if [[ -z "${scripts_dir}" ]]; then
    local worker_lib_dir
    if ! worker_lib_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"; then
      worker_fatal "Claude session fork helper directory is unavailable"
    fi
    scripts_dir="$(dirname -- "${worker_lib_dir}")"
  fi
  local fork_helper="${scripts_dir}/claude-session-fork.mjs"
  if [[ ! -f "${fork_helper}" ]]; then
    worker_fatal "Claude session fork helper is unavailable"
  fi
  local sdk_node_path="${SPROUT_CLAUDE_AGENT_SDK_NODE_PATH:-/usr/local/lib/sprout-claude-agent-sdk/node_modules}"
  if [[ "${sdk_node_path}" != /* || ! -d "${sdk_node_path}" ]]; then
    worker_fatal "Claude session fork SDK path is unavailable"
  fi
  local child_session_id
  if ! child_session_id="$(
    worker_scrub_llm_credential_env
    NODE_PATH="${sdk_node_path}" node "${fork_helper}" "${source_session_id}" "${WORKDIR}"
  )"; then
    worker_fatal "Claude session fork failed"
  fi
  child_session_id="$(printf '%s' "${child_session_id}" | tr -d '\r\n')"
  if [[ ! "${child_session_id}" =~ ^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$ || "${child_session_id}" == "${source_session_id}" ]]; then
    worker_fatal "Claude session fork returned an invalid child session"
  fi
  EXEC_ARGS+=(--resume "${child_session_id}")
  unset LLM_SESSION_ID
}

worker_build_codex_prompt() {
  local prompt="${LLM_PROMPT:-}"
  local system_prompt
  system_prompt="$(worker_build_system_prompt)"
  if [[ -z "${system_prompt}" ]]; then
    printf '%s' "${prompt}"
    return 0
  fi
  if [[ -n "${prompt}" ]]; then
    printf 'System instructions:\n%s\n\nUser task:\n%s' "${system_prompt}" "${prompt}"
    return 0
  fi
  printf 'System instructions:\n%s' "${system_prompt}"
}

worker_build_system_prompt() {
  local system_prompt="${LLM_SYSTEM_PROMPT:-}"
  local response_contract="${LLM_RESPONSE_CONTRACT:-}"
  if [[ -n "${system_prompt}" && -n "${response_contract}" ]]; then
    printf '%s\n\nResponse contract:\n%s' "${system_prompt}" "${response_contract}"
    return 0
  fi
  if [[ -n "${response_contract}" ]]; then
    printf 'Response contract:\n%s' "${response_contract}"
    return 0
  fi
  printf '%s' "${system_prompt}"
}

worker_scrub_llm_payload_env() {
  unset LLM_PROMPT
  unset LLM_SYSTEM_PROMPT
  unset LLM_RESPONSE_SCHEMA
  unset LLM_RESPONSE_CONTRACT
}

# Drops the run's key and every other credential variable the CLIs read: set by an
# image or an operator, those would override the saved key.
worker_scrub_llm_credential_env() {
  unset OPENAI_API_KEY
  unset CODEX_API_KEY
  unset CODEX_ACCESS_TOKEN
  unset ANTHROPIC_API_KEY
  unset ANTHROPIC_AUTH_TOKEN
  unset CLAUDE_CODE_OAUTH_TOKEN
}

worker_reconcile_exec_args_without_mcp() {
  if [[ "${MCP_ENABLED}" == "true" || "${MCP_ENABLED_AT_ARG_BUILD:-false}" != "true" || "${LLM_PROVIDER:-}" != "claude" || "${USE_EXEC_ARRAY:-false}" != "true" ]]; then
    return 0
  fi

  local filtered=()
  local index=0
  while (( index < ${#EXEC_ARGS[@]} )); do
    case "${EXEC_ARGS[$index]}" in
      --mcp-config)
        index=$((index + 2))
        ;;
      --strict-mcp-config)
        index=$((index + 1))
        ;;
      --disallowedTools)
        if [[ "${LLM_RESTRICT_NATIVE_TOOLS:-}" == "1" ]]; then
          filtered+=(--tools "")
        else
          filtered+=(--disallowedTools "WebFetch,WebSearch")
        fi
        index=$((index + 2))
        ;;
      *)
        filtered+=("${EXEC_ARGS[$index]}")
        index=$((index + 1))
        ;;
    esac
  done
  EXEC_ARGS=("${filtered[@]}")
}

# Pick the right helper to materialize the per-run MCP transport config.
worker_generate_mcp_config() {
  if [[ "${MCP_ENABLED}" != "true" ]]; then
    return 0
  fi

  # Auto-detect the helper script location in the worker image or source tree.
  if [[ -z "${SCRIPTS_DIR:-}" ]]; then
    if [[ -n "${BASH_SOURCE[0]:-}" ]]; then
      SCRIPTS_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
    else
      SCRIPTS_DIR="/usr/local/bin"
    fi
  fi

  local err
  if [[ "${MCPLS_ENABLED:-false}" == "true" ]]; then
    if [[ -z "${HOME:-}" ]]; then
      worker_fatal "Missing required env: HOME (mcpls run)"
    fi
    MCPLS_CONFIG_PATH="${MCPLS_CONFIG_PATH:-${HOME}/.config/mcpls/mcpls.toml}"
    MCPLS_WORKSPACE_ROOT="${MCPLS_WORKSPACE_ROOT:-${WORKDIR}}"
    export MCPLS_CONFIG_PATH MCPLS_WORKSPACE_ROOT
    if ! err=$(node "${SCRIPTS_DIR}/generate-mcpls-config.mjs" 2>&1); then
      worker_fatal "Failed to generate mcpls config: ${err}"
    fi
  fi

  case "${LLM_PROVIDER:-}" in
    codex)
      if ! err=$(node "${SCRIPTS_DIR}/generate-codex-config.mjs" 2>&1); then
        worker_fatal "Failed to generate Codex MCP config: ${err}"
      fi
      ;;
    claude)
      if [[ -z "${CLAUDE_HOME:-}" ]]; then
        worker_fatal "Missing required env: CLAUDE_HOME (claude run)"
      fi
      if ! err=$(node "${SCRIPTS_DIR}/generate-claude-mcp-config.mjs" 2>&1); then
        worker_fatal "Failed to write Claude MCP config: ${err}"
      fi
      ;;
    *)
      worker_fatal "Cannot generate MCP config: LLM_PROVIDER must be codex|claude, got '${LLM_PROVIDER:-}'"
      ;;
  esac
}

# Move the run's API key from env into a private file in the provider's home dir, so
# the CLI can sign in after `worker_scrub_llm_credential_env`.
worker_materialize_auth() {
  local key_name
  case "${LLM_PROVIDER:-}" in
    codex) key_name="OPENAI_API_KEY" ;;
    claude) key_name="ANTHROPIC_API_KEY" ;;
    *) return 0 ;;
  esac
  if [[ -z "${!key_name:-}" ]]; then
    if [[ -n "${WORKER_COMMAND:-}" ]]; then
      return 0
    fi
    worker_fatal "Missing required env: ${key_name} (${LLM_PROVIDER} run needs an API key)"
  fi

  case "${LLM_PROVIDER}" in
    codex)
      export CODEX_HOME="${CODEX_HOME:-/home/node/.codex}"
      mkdir -p "${CODEX_HOME}"
      if ! printenv OPENAI_API_KEY | codex login --with-api-key \
        || ! chmod 600 "${CODEX_HOME}/auth.json"; then
        worker_fatal "Failed to save the Codex API key"
      fi
      ;;
    claude)
      export CLAUDE_HOME="${CLAUDE_HOME:-/home/node/.claude}"
      mkdir -p "${CLAUDE_HOME}"
      local key_file="${CLAUDE_HOME}/sprout-api-key"
      rm -f -- "${key_file}"
      if ! (umask 077 && printenv ANTHROPIC_API_KEY > "${key_file}"); then
        worker_fatal "Failed to save the Claude API key"
      fi
      ;;
  esac
}

# Restricted runs get no network interface, only a bind-mounted unix socket. Bridge it onto
# loopback so proxy-aware clients can use HTTP_PROXY. Fail closed: if the socket is missing the
# run must stop rather than silently proceed with no egress at all.
worker_start_egress_forwarder() {
  if [[ -z "${SPROUT_EGRESS_SOCKET:-}" ]]; then
    return 0
  fi
  if [[ ! -S "${SPROUT_EGRESS_SOCKET}" ]]; then
    worker_fatal "network access denied: egress socket ${SPROUT_EGRESS_SOCKET} is missing; the worker image may predate restricted networking"
  fi
  if [[ ! -x "${SPROUT_EGRESS_FORWARDER:-/usr/local/bin/egress-forwarder.mjs}" ]]; then
    worker_fatal "network access denied: egress forwarder is not installed in this worker image"
  fi
  node "${SPROUT_EGRESS_FORWARDER:-/usr/local/bin/egress-forwarder.mjs}" &
  local forwarder_pid=$!
  local waited=0
  while [[ ${waited} -lt 50 ]]; do
    if ! kill -0 "${forwarder_pid}" 2>/dev/null; then
      worker_fatal "network access denied: egress forwarder exited during startup"
    fi
    # fd 9, never 3 or 4: worker_main parks the original stdout/stderr there and the CLI
    # writes to them, so borrowing those descriptors here would break the run silently.
    if (exec 9<>"/dev/tcp/127.0.0.1/${SPROUT_EGRESS_PORT:-3128}") 2>/dev/null; then
      return 0
    fi
    sleep 0.1
    waited=$((waited + 1))
  done
  worker_fatal "network access denied: egress forwarder did not start listening"
}

# Top-level worker pipeline. Reads env, validates the mounted cwd, materializes
# config/auth, and executes the CLI. Storage lifecycle is controlled externally.
worker_main() {
  export GIT_TERMINAL_PROMPT=0

  # Suppress entrypoint output by default; re-enable for the worker CLI only.
  # fd 3/4 are the original stdout/stderr — final CLI output goes there.
  exec 3>&1 4>&2
  exec 1>/dev/null 2>/dev/null

  worker_load_file_env
  worker_decode_base64_env

  case "${MCPLS_ENABLED:-false}" in
    true|false) ;;
    *) worker_fatal "Invalid MCPLS_ENABLED: expected true or false" ;;
  esac

  MCP_ENABLED="false"
  if [[ -n "${MCP_UNIX_SOCKET_PATH:-}" || -n "${EXTERNAL_MCP_SERVERS_JSON:-}" || "${MCPLS_ENABLED:-false}" == "true" ]]; then
    MCP_ENABLED="true"
  fi
  MCP_ENABLED_AT_ARG_BUILD="${MCP_ENABLED}"

  if [[ -z "${AGENT_RUNTIME_CWD:-}" ]]; then
    worker_fatal "Missing required env: AGENT_RUNTIME_CWD"
  fi
  if [[ "${AGENT_RUNTIME_CWD}" != /* || "${AGENT_RUNTIME_CWD}" == *\\* ]]; then
    worker_fatal "Invalid AGENT_RUNTIME_CWD: expected a normalized absolute POSIX path"
  fi
  local resolved_cwd
  if ! resolved_cwd="$(realpath -e -- "${AGENT_RUNTIME_CWD}" 2>/dev/null)"; then
    worker_fatal "Agent runtime cwd does not exist: ${AGENT_RUNTIME_CWD}"
  fi
  if [[ ! -d "${resolved_cwd}" ]]; then
    worker_fatal "Agent runtime cwd is not a directory: ${AGENT_RUNTIME_CWD}"
  fi
  if [[ "${resolved_cwd}" != "${AGENT_RUNTIME_CWD}" ]]; then
    worker_fatal "Invalid AGENT_RUNTIME_CWD: path must be normalized and must not contain symlinks"
  fi
  WORKDIR="${resolved_cwd}"
  export WORKDIR
  cd -- "${WORKDIR}"

  # The egress forwarder keeps running next to the CLI, so it must not inherit the key.
  worker_materialize_auth
  worker_scrub_llm_credential_env

  worker_start_egress_forwarder

  worker_build_exec_args
  worker_scrub_llm_payload_env

  worker_reconcile_exec_args_without_mcp
  worker_generate_mcp_config
  worker_fork_codex_session
  worker_fork_claude_session
  unset LLM_SESSION_ID
  unset NODE_PATH
  unset SPROUT_CLAUDE_AGENT_SDK_NODE_PATH

  if [[ "${USE_EXEC_ARRAY}" == "true" ]]; then
    if [[ "${CODEX_STDIN_PROMPT+x}" == "x" ]]; then
      exec 8<<<"${CODEX_STDIN_PROMPT}"
      unset CODEX_STDIN_PROMPT
      exec "${EXEC_ARGS[@]}" <&8 8<&- >&3 2>&4
    else
      exec "${EXEC_ARGS[@]}" >&3 2>&4
    fi
  else
    exec bash -lc "exec ${WORKER_COMMAND}" >&3 2>&4
  fi

}
