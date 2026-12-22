#!/usr/bin/env bash
set -euo pipefail

DATA_DIR="${SPROUT_DATA_DIR:?}"
DATABASE_PATH="${DATA_DIR}/tasks.sqlite"
MAIN_CONTAINER="${SPROUT_CONTAINER_NAME:-sprout}"

if [[ "${DATA_DIR}" != /* || "${DATA_DIR}" == / || "${DATA_DIR}" == *//* || "${DATA_DIR}" == */../* || "${DATA_DIR}" == */.. ]]; then
  echo "ERROR: SPROUT_DATA_DIR must be a normalized absolute path other than /" >&2
  exit 64
fi
if [[ ! -e "${DATABASE_PATH}" ]]; then
  exit 0
fi
if [[ ! -f "${DATABASE_PATH}" || -L "${DATABASE_PATH}" ]]; then
  echo "ERROR: ${DATABASE_PATH} must be a regular SQLite database" >&2
  exit 1
fi

database_scalar() {
  sqlite3 -readonly -batch -noheader -cmd ".timeout 5000" "${DATABASE_PATH}" "$1"
}

APPLICATION_TABLES="$(database_scalar "SELECT count(*) FROM sqlite_master WHERE type='table' AND name NOT IN ('migrations', 'sqlite_sequence');")"
if [[ "${APPLICATION_TABLES}" != "0" ]]; then
  MIGRATION_TABLE="$(database_scalar "SELECT count(*) FROM sqlite_master WHERE type='table' AND name='migrations';")"
  BASELINE_MIGRATION="0"
  if [[ "${MIGRATION_TABLE}" == "1" ]]; then
    BASELINE_MIGRATION="$(database_scalar "SELECT count(*) FROM migrations WHERE name='FreshBaseline1786300000000';")"
  fi
  if [[ "${MIGRATION_TABLE}" != "1" || "${BASELINE_MIGRATION}" != "1" ]]; then
    echo "ERROR: database_reset_required: database is not on the exact fresh baseline; preserve a cold backup and reset it manually" >&2
    exit 1
  fi
fi

WORKFLOW_TABLE="$(database_scalar "SELECT count(*) FROM sqlite_master WHERE type='table' AND name='workflow_runs';")"
if [[ "${WORKFLOW_TABLE}" == "1" ]]; then
  BLOCKING_WORKFLOWS="$(database_scalar "SELECT count(*) FROM workflow_runs WHERE status = 'running' AND (lockExpiresAt IS NULL OR datetime(lockExpiresAt) IS NULL OR julianday(lockExpiresAt) > julianday(CURRENT_TIMESTAMP));")"
  if [[ "${BLOCKING_WORKFLOWS}" != "0" ]]; then
    echo "ERROR: refusing deployment while ${BLOCKING_WORKFLOWS} workflow runs hold active or malformed leases" >&2
    exit 1
  fi
elif [[ "${WORKFLOW_TABLE}" != "0" ]]; then
  echo "ERROR: unexpected workflow_runs table count" >&2
  exit 1
fi

CONVERSATION_QUEUE_TABLE="$(database_scalar "SELECT count(*) FROM sqlite_master WHERE type='table' AND name='conversation_turn_queue';")"
if [[ "${CONVERSATION_QUEUE_TABLE}" == "1" ]]; then
  BLOCKING_CONVERSATIONS="$(database_scalar "SELECT count(*) FROM conversation_turn_queue WHERE status = 'processing' AND (leaseExpiresAt IS NULL OR datetime(leaseExpiresAt) IS NULL OR julianday(leaseExpiresAt) > julianday(CURRENT_TIMESTAMP));")"
  if [[ "${BLOCKING_CONVERSATIONS}" != "0" ]]; then
    echo "ERROR: refusing deployment while ${BLOCKING_CONVERSATIONS} conversation turns hold active or malformed leases" >&2
    exit 1
  fi
elif [[ "${CONVERSATION_QUEUE_TABLE}" != "0" ]]; then
  echo "ERROR: unexpected conversation_turn_queue table count" >&2
  exit 1
fi

PANEL_USAGE_TABLE="$(database_scalar "SELECT count(*) FROM sqlite_master WHERE type='table' AND name='panel_usage_facts';")"
if [[ "${PANEL_USAGE_TABLE}" == "1" ]]; then
  RESERVED_DIRECT_PROVIDER_ATTEMPTS="$(database_scalar "SELECT count(*) FROM panel_usage_facts WHERE sourceType = 'direct_provider_attempt' AND status = 'reserved';")"
  if [[ "${RESERVED_DIRECT_PROVIDER_ATTEMPTS}" != "0" ]]; then
    echo "ERROR: refusing deployment while ${RESERVED_DIRECT_PROVIDER_ATTEMPTS} direct provider attempts remain reserved" >&2
    exit 1
  fi
elif [[ "${PANEL_USAGE_TABLE}" != "0" ]]; then
  echo "ERROR: unexpected panel_usage_facts table count" >&2
  exit 1
fi

mapfile -t ACTIVE_CHILDREN < <(
  docker ps --format '{{.Names}}' | while IFS= read -r name; do
    case "${name}" in
      ""|"${MAIN_CONTAINER}") ;;
      sprout-*) printf '%s\n' "${name}" ;;
    esac
  done
)
if (( ${#ACTIVE_CHILDREN[@]} > 0 )); then
  echo "ERROR: refusing deployment while child containers are running: ${ACTIVE_CHILDREN[*]}" >&2
  exit 1
fi
