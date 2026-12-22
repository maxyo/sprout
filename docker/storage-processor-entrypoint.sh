#!/usr/bin/env bash
set -euo pipefail

readonly STORAGE_ROOT="$(cd /workspace 2>/dev/null && pwd -P || printf '%s' /workspace)"

storage_fatal() {
  printf '%s\n' "$1" >&2
  exit 1
}

storage_decode_env() {
  local keys="${SPROUT_STORAGE_BASE64_ENV_KEYS:-}"
  local IFS=','
  local key
  for key in ${keys}; do
    [[ -n "${key}" ]] || continue
    [[ "${key}" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]] || storage_fatal "Invalid encoded environment key."
    local encoded_key="${key}__BASE64"
    [[ -v "${encoded_key}" ]] || storage_fatal "Missing encoded environment value for ${key}."
    local encoded="${!encoded_key}"
    local decoded
    if ! IFS= read -r -d '' decoded < <(printf '%s' "${encoded}" | base64 -d 2>/dev/null && printf '\0'); then
      storage_fatal "Failed to decode environment value for ${key}."
    fi
    printf -v "${key}" '%s' "${decoded}"
    export "${key}"
    unset "${encoded_key}"
  done
  unset SPROUT_STORAGE_BASE64_ENV_KEYS
}

storage_resolve_path() {
  STORAGE_PATH_VALUE="${STORAGE_PATH:-}" node <<'NODE'
const fs = require('node:fs');
const path = require('node:path');

const relative = process.env.STORAGE_PATH_VALUE || '';
if (relative === '.') {
  process.stdout.write(fs.realpathSync('/workspace'));
  process.exit(0);
}
if (
  !relative
  || relative.startsWith('/')
  || relative.includes('\\')
  || relative.includes('\0')
  || relative.split('/').some((segment) => !segment || segment === '.' || segment === '..')
) {
  process.stderr.write('Storage path must be a normalized relative POSIX path.\n');
  process.exit(1);
}

const root = fs.realpathSync('/workspace');
const candidate = path.resolve(root, relative);
if (candidate !== root && !candidate.startsWith(`${root}${path.sep}`)) {
  process.stderr.write('Storage path escapes the mounted storage.\n');
  process.exit(1);
}

let existing = candidate;
while (!fs.existsSync(existing)) {
  const parent = path.dirname(existing);
  if (parent === existing) break;
  existing = parent;
}
const realExisting = fs.realpathSync(existing);
if (realExisting !== root && !realExisting.startsWith(`${root}${path.sep}`)) {
  process.stderr.write('Storage path resolves outside the mounted storage.\n');
  process.exit(1);
}
if (realExisting !== path.resolve(existing)) {
  process.stderr.write('Storage path must not contain symbolic links.\n');
  process.exit(1);
}
process.stdout.write(candidate);
NODE
}

storage_replace_root_contents() {
  local staged="$1"
  local root="$2"
  local entry
  local had_dotglob=0
  local had_nullglob=0
  shopt -q dotglob && had_dotglob=1
  shopt -q nullglob && had_nullglob=1
  shopt -s dotglob nullglob
  for entry in "${root}"/*; do
    [[ "${entry}" == "${staged}" ]] && continue
    rm -rf -- "${entry}"
  done
  for entry in "${staged}"/*; do
    mv -- "${entry}" "${root}/"
  done
  (( had_dotglob )) || shopt -u dotglob
  (( had_nullglob )) || shopt -u nullglob
  rmdir -- "${staged}"
}

storage_cleanup() {
  if [[ -n "${STORAGE_GIT_CREDENTIAL_FILE:-}" ]]; then
    rm -f -- "${STORAGE_GIT_CREDENTIAL_FILE}" 2>/dev/null || true
  fi
  if [[ "${STORAGE_CREATED_NPMRC:-false}" == "true" ]]; then
    rm -f "${HOME:-/home/node}/.npmrc" 2>/dev/null || true
  fi
  if [[ -n "${STORAGE_CHECKOUT_TEMP:-}" ]]; then
    rm -rf -- "${STORAGE_CHECKOUT_TEMP}" 2>/dev/null || true
  fi
  unset STORAGE_GIT_TOKEN
}

storage_git() {
  local safe_config=(
    -c core.hooksPath=/dev/null
    -c core.fsmonitor=false
    -c commit.gpgSign=false
    -c tag.gpgSign=false
    -c credential.helper=
    -c protocol.allow=never
    -c protocol.http.allow=always
    -c protocol.https.allow=always
  )
  if [[ -n "${STORAGE_GIT_CREDENTIAL_FILE:-}" ]]; then
    safe_config+=(
      -c "credential.helper=store --file=${STORAGE_GIT_CREDENTIAL_FILE}"
    )
  fi
  GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null git "${safe_config[@]}" "$@"
}

storage_configure_git_credentials() {
  local remote="$1"
  local token="${STORAGE_GIT_TOKEN:-}"
  if [[ -z "${token}" || ! "${remote}" =~ ^https:// ]]; then
    return 0
  fi
  GIT_REMOTE_URL="${remote}" GIT_ALLOWED_ORIGIN="${GIT_ALLOWED_HTTPS_ORIGIN:-}" node <<'NODE'
const remote = new URL(process.env.GIT_REMOTE_URL || '');
const allowedOrigin = process.env.GIT_ALLOWED_ORIGIN || '';
if (!allowedOrigin || remote.origin !== allowedOrigin || remote.username || remote.password) {
  process.stderr.write('Git credential target does not match the configured repository origin.\n');
  process.exit(1);
}
NODE
  local host_port="${remote#https://}"
  host_port="${host_port%%/*}"
  local credential_file
  credential_file="$(mktemp "${TMPDIR:-/tmp}/sprout-git-credentials.XXXXXX")"
  GIT_REMOTE_HOST="${host_port}" GIT_AUTH_USER_VALUE="${GIT_AUTH_USER:-oauth2}" GIT_TOKEN_VALUE="${token}" \
    node <<'NODE' > "${credential_file}"
const host = process.env.GIT_REMOTE_HOST;
const user = encodeURIComponent(process.env.GIT_AUTH_USER_VALUE || 'oauth2');
const token = encodeURIComponent(process.env.GIT_TOKEN_VALUE || '');
process.stdout.write(`https://${user}:${token}@${host}\n`);
NODE
  chmod 600 "${credential_file}"
  STORAGE_GIT_CREDENTIAL_FILE="${credential_file}"
}

storage_validate_checkout_ref() {
  local branch="$1"
  [[ "${branch}" != -* ]] || storage_fatal "Git branch must not start with '-'."
  if [[ "${branch}" =~ ^([0-9a-fA-F]{40}|[0-9a-fA-F]{64})$ ]]; then
    return 0
  fi
  storage_git check-ref-format --branch "${branch}" >/dev/null 2>&1 \
    || storage_fatal "Invalid Git branch."
}

storage_validate_branch() {
  local branch="$1"
  [[ "${branch}" != -* ]] || storage_fatal "Git branch must not start with '-'."
  storage_git check-ref-format --branch "${branch}" >/dev/null 2>&1 \
    || storage_fatal "Invalid Git branch."
}

storage_checkout() {
  local repository_dir="$1"
  local destination_dir="${repository_dir}"
  local remote="${GIT_REPOSITORY_URL:-}"
  local branch="${GIT_BRANCH:-}"
  local base_branch="${GIT_BASE_BRANCH:-main}"
  [[ -n "${remote}" ]] || storage_fatal "Repository URL is required."
  [[ -n "${branch}" ]] || storage_fatal "Repository branch is required."
  [[ -n "${base_branch}" ]] || storage_fatal "Repository base branch is required."
  storage_validate_checkout_ref "${branch}"
  storage_validate_branch "${base_branch}"
  storage_configure_git_credentials "${remote}"

  mkdir -p "$(dirname "${destination_dir}")"
  local staging_parent
  if [[ "${destination_dir}" == "${STORAGE_ROOT}" ]]; then
    staging_parent="${destination_dir}"
  else
    staging_parent="$(dirname "${destination_dir}")"
  fi
  repository_dir="$(mktemp -d "${staging_parent}/.sprout-checkout.XXXXXX")"
  STORAGE_CHECKOUT_TEMP="${repository_dir}"
  storage_git clone --no-checkout -- "${remote}" "${repository_dir}" >/dev/null

  storage_git -C "${repository_dir}" fetch --prune "${remote}" \
    "+refs/heads/${base_branch}:refs/remotes/origin/${base_branch}" >/dev/null
  local base_sha
  base_sha="$(storage_git -C "${repository_dir}" rev-parse "refs/remotes/origin/${base_branch}^{commit}")"
  if [[ -n "${GIT_EXPECTED_BASE_SHA:-}" && "${base_sha}" != "${GIT_EXPECTED_BASE_SHA}" ]]; then
    storage_fatal "Repository base ref changed while checkout was being prepared."
  fi

  if [[ "${branch}" =~ ^([0-9a-fA-F]{40}|[0-9a-fA-F]{64})$ ]]; then
    if ! storage_git -C "${repository_dir}" rev-parse --verify "${branch}^{commit}" >/dev/null 2>&1; then
      storage_git -C "${repository_dir}" fetch "${remote}" "${branch}" >/dev/null
    fi
    local detached_sha
    detached_sha="$(storage_git -C "${repository_dir}" rev-parse --verify "${branch}^{commit}")" \
      || storage_fatal "Requested repository commit is unavailable."
    if [[ -n "${GIT_EXPECTED_HEAD_SHA:-}" && "${detached_sha}" != "${GIT_EXPECTED_HEAD_SHA}" ]]; then
      storage_fatal "Repository ref changed while checkout was being prepared."
    fi
    storage_git -C "${repository_dir}" checkout --detach "${detached_sha}" >/dev/null
  else
    if [[ "${branch}" != "${base_branch}" ]]; then
      local remote_branch_status
      set +e
      storage_git -C "${repository_dir}" ls-remote --exit-code --heads "${remote}" \
        "refs/heads/${branch}" >/dev/null
      remote_branch_status="$?"
      set -e
      case "${remote_branch_status}" in
        0)
          storage_git -C "${repository_dir}" fetch "${remote}" \
            "+refs/heads/${branch}:refs/remotes/origin/${branch}" >/dev/null
          ;;
        2)
          storage_git -C "${repository_dir}" update-ref -d "refs/remotes/origin/${branch}"
          ;;
        *)
          storage_fatal "Failed to determine whether the repository branch exists."
          ;;
      esac
    fi
  fi

  if [[ ! "${branch}" =~ ^([0-9a-fA-F]{40}|[0-9a-fA-F]{64})$ ]] \
      && storage_git -C "${repository_dir}" show-ref --verify --quiet "refs/remotes/origin/${branch}"; then
    if [[ -n "${GIT_EXPECTED_HEAD_SHA:-}" ]]; then
      local fetched_sha
      fetched_sha="$(storage_git -C "${repository_dir}" rev-parse "refs/remotes/origin/${branch}^{commit}")"
      [[ "${fetched_sha}" == "${GIT_EXPECTED_HEAD_SHA}" ]] \
        || storage_fatal "Repository ref changed while checkout was being prepared."
    fi
    storage_git -C "${repository_dir}" checkout -B "${branch}" "origin/${branch}" >/dev/null
  elif [[ ! "${branch}" =~ ^([0-9a-fA-F]{40}|[0-9a-fA-F]{64})$ ]]; then
    storage_git -C "${repository_dir}" show-ref --verify --quiet "refs/remotes/origin/${base_branch}" \
      || storage_fatal "Repository base branch was not found."
    storage_git -C "${repository_dir}" checkout -B "${branch}" "origin/${base_branch}" >/dev/null
  fi

  local head_sha
  head_sha="$(storage_git -C "${repository_dir}" rev-parse HEAD)"
  if [[ -n "${GIT_EXPECTED_HEAD_SHA:-}" && "${head_sha}" != "${GIT_EXPECTED_HEAD_SHA}" ]]; then
    storage_fatal "Repository ref changed while checkout was being prepared."
  fi
  if [[ "${destination_dir}" == "${STORAGE_ROOT}" ]]; then
    storage_replace_root_contents "${repository_dir}" "${destination_dir}"
  else
    rm -rf -- "${destination_dir}"
    mv -- "${repository_dir}" "${destination_dir}"
  fi
  STORAGE_CHECKOUT_TEMP=""
  STORAGE_OUTPUT_BRANCH="${branch}" STORAGE_OUTPUT_BASE_BRANCH="${base_branch}" \
  STORAGE_OUTPUT_BASE_SHA="${base_sha}" STORAGE_OUTPUT_HEAD_SHA="${head_sha}" \
    node <<'NODE'
process.stdout.write(`${JSON.stringify({
  branch: process.env.STORAGE_OUTPUT_BRANCH,
  baseBranch: process.env.STORAGE_OUTPUT_BASE_BRANCH,
  baseSha: process.env.STORAGE_OUTPUT_BASE_SHA,
  headSha: process.env.STORAGE_OUTPUT_HEAD_SHA,
})}\n`);
NODE
}

storage_materialize_npmrc() {
  [[ -n "${WORKER_NPMRC:-}" ]] || return 0
  local npmrc="${HOME:-/home/node}/.npmrc"
  mkdir -p "$(dirname "${npmrc}")"
  printf '%s\n' "${WORKER_NPMRC}" > "${npmrc}"
  chmod 600 "${npmrc}"
  STORAGE_CREATED_NPMRC="true"
}

storage_install_npm_dependencies() {
  local repository_dir="$1"
  if [[ ! -f "${repository_dir}/package.json" ]]; then
    STORAGE_NPM_DIRECTORY="${repository_dir}" STORAGE_NPM_INSPECT=false storage_npm_state
    return 0
  fi
  storage_materialize_npmrc
  cd "${repository_dir}"
  export NPM_CONFIG_IGNORE_SCRIPTS=true

  local command
  local lockfile=""
  if [[ -f npm-shrinkwrap.json ]]; then
    command="ci"
    lockfile="npm-shrinkwrap.json"
    npm ci --ignore-scripts --no-audit --no-fund >&2
  elif [[ -f package-lock.json ]]; then
    command="ci"
    lockfile="package-lock.json"
    npm ci --ignore-scripts --no-audit --no-fund >&2
  else
    command="install"
    npm install --ignore-scripts --no-audit --no-fund --package-lock=false >&2
  fi

  STORAGE_NPM_DIRECTORY="${repository_dir}" STORAGE_NPM_INSPECT=false storage_npm_state
}

storage_npm_state() {
  node <<'NODE'
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const directory = process.env.STORAGE_NPM_DIRECTORY || '';
const packageFile = path.join(directory, 'package.json');
const shrinkwrapFile = path.join(directory, 'npm-shrinkwrap.json');
const packageLockFile = path.join(directory, 'package-lock.json');
const packageExists = fs.existsSync(packageFile);
let lockfile = null;
if (packageExists) {
  if (fs.existsSync(shrinkwrapFile)) lockfile = 'npm-shrinkwrap.json';
  else if (fs.existsSync(packageLockFile)) lockfile = 'package-lock.json';
}
const command = packageExists ? (lockfile === null ? 'install' : 'ci') : 'skipped';
const hash = crypto.createHash('sha256');
const inputs = packageExists
  ? ['package.json', ...(lockfile === null ? [] : [lockfile])]
  : [];
for (const name of inputs) {
  const content = fs.readFileSync(path.join(directory, name));
  hash.update(`${name}\0${content.byteLength}\0`);
  hash.update(content);
}
const output = {
  command,
  lockfile,
  inputDigest: `sha256:${hash.digest('hex')}`,
};
if (process.env.STORAGE_NPM_INSPECT === 'true') {
  output.installed = !packageExists || fs.existsSync(path.join(directory, 'node_modules'));
}
process.stdout.write(`${JSON.stringify(output)}\n`);
NODE
}

storage_inspect_npm_dependencies() {
  local repository_dir="$1"
  STORAGE_NPM_DIRECTORY="${repository_dir}" STORAGE_NPM_INSPECT=true storage_npm_state
}

storage_commit_and_push() {
  local repository_dir="$1"
  [[ -d "${repository_dir}/.git" ]] || storage_fatal "Git repository was not found at the requested storage path."
  [[ -n "${GIT_COMMIT_MESSAGE:-}" ]] || storage_fatal "Git commit message is required."
  [[ -n "${STORAGE_GIT_TOKEN:-}" ]] || storage_fatal "Git credentials are required to push repository changes."
  [[ -n "${GIT_REPOSITORY_URL:-}" ]] || storage_fatal "Trusted repository URL is required to push repository changes."

  local current_branch
  current_branch="$(storage_git -C "${repository_dir}" symbolic-ref --quiet --short HEAD 2>/dev/null || true)"
  local current_head
  current_head="$(storage_git -C "${repository_dir}" rev-parse HEAD)"
  if [[ -n "${GIT_EXPECTED_HEAD_SHA:-}" && "${current_head}" != "${GIT_EXPECTED_HEAD_SHA}" ]]; then
    storage_fatal "Repository HEAD changed since the exact checkout."
  fi
  local branch="${GIT_BRANCH:-${current_branch}}"
  [[ -n "${branch}" ]] || storage_fatal "A target branch is required for a detached checkout."
  storage_validate_branch "${branch}"

  local remote="${GIT_REPOSITORY_URL}"
  storage_git -C "${repository_dir}" remote set-url origin "${remote}"
  storage_git -C "${repository_dir}" config user.name "${GIT_AUTHOR_NAME:-sprout}"
  storage_git -C "${repository_dir}" config user.email "${GIT_AUTHOR_EMAIL:-sprout@local}"
  storage_git -C "${repository_dir}" add -A

  local committed="false"
  if ! storage_git -C "${repository_dir}" diff --cached --quiet --no-ext-diff; then
    storage_git -C "${repository_dir}" commit -m "${GIT_COMMIT_MESSAGE}" >/dev/null
    committed="true"
  fi

  local should_push="${committed}"
  if [[ "${should_push}" != "true" ]]; then
    if storage_git -C "${repository_dir}" rev-parse --verify --quiet "refs/remotes/origin/${branch}" >/dev/null; then
      local ahead_count
      ahead_count="$(storage_git -C "${repository_dir}" rev-list --count "refs/remotes/origin/${branch}..HEAD")"
      [[ "${ahead_count}" != "0" ]] && should_push="true"
    else
      should_push="true"
    fi
  fi

  local pushed="false"
  if [[ "${should_push}" == "true" ]]; then
    storage_configure_git_credentials "${remote}"
    storage_git -C "${repository_dir}" push -- "${remote}" "HEAD:refs/heads/${branch}" >/dev/null
    pushed="true"
  fi
  local commit_sha
  commit_sha="$(storage_git -C "${repository_dir}" rev-parse HEAD)"
  STORAGE_OUTPUT_BRANCH="${branch}" STORAGE_OUTPUT_COMMITTED="${committed}" \
    STORAGE_OUTPUT_PUSHED="${pushed}" STORAGE_OUTPUT_COMMIT_SHA="${commit_sha}" node <<'NODE'
process.stdout.write(`${JSON.stringify({
  branch: process.env.STORAGE_OUTPUT_BRANCH,
  committed: process.env.STORAGE_OUTPUT_COMMITTED === 'true',
  pushed: process.env.STORAGE_OUTPUT_PUSHED === 'true',
  commitSha: process.env.STORAGE_OUTPUT_COMMIT_SHA,
})}\n`);
NODE
}

storage_inspect_remote_head() {
  local repository_dir="$1"
  [[ -d "${repository_dir}/.git" ]] \
    || storage_fatal "Git repository was not found at the requested storage path."
  local remote="${GIT_REPOSITORY_URL:-}"
  local branch="${GIT_BRANCH:-}"
  [[ -n "${remote}" ]] || storage_fatal "Trusted repository URL is required."
  [[ -n "${branch}" ]] || storage_fatal "Repository branch is required."
  storage_validate_branch "${branch}"
  storage_configure_git_credentials "${remote}"
  local output
  local status
  set +e
  output="$(storage_git -C "${repository_dir}" ls-remote --exit-code --heads \
    "${remote}" "refs/heads/${branch}" 2>/dev/null)"
  status="$?"
  set -e
  if [[ "${status}" == "2" ]]; then
    node -e 'process.stdout.write(`${JSON.stringify({headSha: null})}\n`)'
    return 0
  fi
  [[ "${status}" == "0" ]] || storage_fatal "Failed to inspect remote repository branch."
  local head_sha="${output%%[[:space:]]*}"
  STORAGE_OUTPUT_HEAD_SHA="${head_sha}" node <<'NODE'
process.stdout.write(`${JSON.stringify({headSha: process.env.STORAGE_OUTPUT_HEAD_SHA})}\n`);
NODE
}

storage_decode_env
STORAGE_GIT_TOKEN="${GIT_TOKEN:-}"
unset GIT_TOKEN
trap storage_cleanup EXIT

repository_dir="$(storage_resolve_path)" || storage_fatal "Invalid storage path."
case "${STORAGE_PROCESSOR_OPERATION:-}" in
  checkout)
    storage_checkout "${repository_dir}"
    ;;
  install_npm_dependencies)
    storage_install_npm_dependencies "${repository_dir}"
    ;;
  inspect_npm_dependencies)
    storage_inspect_npm_dependencies "${repository_dir}"
    ;;
  commit_and_push)
    storage_commit_and_push "${repository_dir}"
    ;;
  inspect_remote_head)
    storage_inspect_remote_head "${repository_dir}"
    ;;
  inspect_workspace)
    WORKDIR=/workspace REPOSITORY_PATH="${STORAGE_PATH}" GIT_BASE_BRANCH="${GIT_BASE_BRANCH:-}" \
      node /usr/local/bin/workspace-inspection.mjs
    ;;
  run_project_check)
    WORKDIR=/workspace REPOSITORY_PATH="${STORAGE_PATH}" \
      PROJECT_CHECKS="${PROJECT_CHECKS:-}" \
      PROJECT_CHECK_TIMEOUT_MS="${PROJECT_CHECK_TIMEOUT_MS:-}" \
      PROJECT_CHECK_OUTPUT_BYTES="${PROJECT_CHECK_OUTPUT_BYTES:-}" \
      node /usr/local/bin/project-check.mjs
    ;;
  read_workspace_diff)
    WORKDIR=/workspace REPOSITORY_PATH="${STORAGE_PATH}" \
      DIFF_MAX_FILES="${DIFF_MAX_FILES:-}" \
      DIFF_MAX_FILE_PATCH_BYTES="${DIFF_MAX_FILE_PATCH_BYTES:-}" \
      DIFF_MAX_TOTAL_PATCH_BYTES="${DIFF_MAX_TOTAL_PATCH_BYTES:-}" \
      DIFF_PATHS_JSON="${DIFF_PATHS_JSON:-}" \
      node /usr/local/bin/workspace-diff.mjs
    ;;
  inspect_workspace_revision)
    WORKDIR=/workspace REPOSITORY_PATH="${STORAGE_PATH}" DIFF_REVISION_ONLY=true \
      node /usr/local/bin/workspace-diff.mjs
    ;;
  *)
    storage_fatal "Unknown storage processor operation."
    ;;
esac
