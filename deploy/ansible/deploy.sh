#!/usr/bin/env bash
set -euo pipefail

USE_EXISTING_IMAGES="${SPROUT_USE_EXISTING_IMAGES:-0}"
if [[ "${USE_EXISTING_IMAGES}" != 0 && "${USE_EXISTING_IMAGES}" != 1 ]]; then
  echo "ERROR: SPROUT_USE_EXISTING_IMAGES must be 0 or 1" >&2
  exit 64
fi
if [[ "${USE_EXISTING_IMAGES}" == 1 && -z "${SPROUT_RELEASE_ID:-}" ]]; then
  echo "ERROR: SPROUT_USE_EXISTING_IMAGES requires an explicit SPROUT_RELEASE_ID" >&2
  exit 64
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "${SCRIPT_DIR}/../.." && pwd)"
INVENTORY_PATH="${1:-${SPROUT_ANSIBLE_INVENTORY:-}}"

if [[ -z "${INVENTORY_PATH}" || ! -f "${INVENTORY_PATH}" ]]; then
  echo "Usage: $0 <inventory.yml>" >&2
  exit 64
fi
for command_name in ansible-playbook docker find flock git node sha256sum sort tar; do
  if ! command -v "${command_name}" >/dev/null 2>&1; then
    echo "ERROR: ${command_name} is required" >&2
    exit 1
  fi
done

source "${SCRIPT_DIR}/deploy-lock.sh"
acquire_sprout_deploy_lock "${XDG_CACHE_HOME:-${HOME}/.cache}/sprout"

REVISION="$(git -C "${ROOT_DIR}" rev-parse HEAD)"
SHORT_REVISION="${REVISION:0:12}"
BUILD_TIME="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
RELEASE_ID="${SPROUT_RELEASE_ID:-${SHORT_REVISION}-$(date -u +%Y%m%d%H%M%S)}"
if [[ ! "${RELEASE_ID}" =~ ^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$ ]]; then
  echo "ERROR: SPROUT_RELEASE_ID must be a safe Docker tag fragment" >&2
  exit 64
fi

APP_IMAGE="sprout-app:${RELEASE_ID}"
WORKER_IMAGE="sprout-worker:${RELEASE_ID}"
BUNDLE_DIR="$(mktemp -d /tmp/sprout-deploy.XXXXXX)"
if [[ -z "${BUNDLE_DIR}" || "${BUNDLE_DIR}" != /tmp/sprout-deploy.* || ! -d "${BUNDLE_DIR}" ]]; then
  echo "ERROR: failed to create a safe deployment directory" >&2
  exit 1
fi
cleanup() {
  rm -rf -- "${BUNDLE_DIR:?}"
}
trap cleanup EXIT
IMAGE_LAYOUT_DIR="${BUNDLE_DIR}/images"
install -d -m 0700 "${IMAGE_LAYOUT_DIR}"

if [[ "${USE_EXISTING_IMAGES}" == 0 ]]; then
docker build \
  -f "${ROOT_DIR}/deploy/docker/app.Dockerfile" \
  --build-arg "APP_VERSION=$(node -p "require('${ROOT_DIR}/package.json').version")" \
  --build-arg "APP_REVISION=${REVISION}" \
  --build-arg "APP_BUILD_TIME=${BUILD_TIME}" \
  -t "${APP_IMAGE}" \
  "${ROOT_DIR}"
docker build \
  -f "${ROOT_DIR}/deploy/docker/worker.Dockerfile" \
  -t "${WORKER_IMAGE}" \
  "${ROOT_DIR}"
fi

APP_IMAGE_ID="$(docker image inspect --format '{{.Id}}' "${APP_IMAGE}")"
WORKER_IMAGE_ID="$(docker image inspect --format '{{.Id}}' "${WORKER_IMAGE}")"
docker save "${APP_IMAGE}" "${WORKER_IMAGE}" \
  | tar -xf - -C "${IMAGE_LAYOUT_DIR}"

INVALID_LAYOUT_ENTRY="$(
  find "${IMAGE_LAYOUT_DIR}" -mindepth 1 ! -type f ! -type d -print -quit
)"
if [[ -n "${INVALID_LAYOUT_ENTRY}" ]]; then
  echo "ERROR: Docker image layout contains a non-regular entry" >&2
  exit 1
fi

(
  cd "${IMAGE_LAYOUT_DIR}"
  find . -type f \
    ! -path './IMAGE_FILES' \
    ! -path './SHA256SUMS' \
    -print \
    | LC_ALL=C sort \
    | while IFS= read -r image_path; do
        printf '%s\n' "${image_path#./}"
      done > IMAGE_FILES
  if [[ ! -s IMAGE_FILES ]]; then
    echo "ERROR: Docker image layout is empty" >&2
    exit 1
  fi
  while IFS= read -r image_file; do
    if [[ ! "${image_file}" =~ ^[A-Za-z0-9][A-Za-z0-9._/-]*$ ]] \
      || [[ "/${image_file}/" == *'/../'* ]] \
      || [[ "/${image_file}/" == *'/./'* ]] \
      || [[ "${image_file}" == *'//'* ]]; then
      echo "ERROR: Docker image layout contains an unsafe path" >&2
      exit 1
    fi
    sha256sum -- "${image_file}"
  done < IMAGE_FILES
  sha256sum -- IMAGE_FILES
) > "${IMAGE_LAYOUT_DIR}/SHA256SUMS"
IMAGE_LAYOUT_SHA256="$(
  sha256sum "${IMAGE_LAYOUT_DIR}/SHA256SUMS" | awk '{print $1}'
)"

# `docker image inspect --format '{{.Id}}'` reports the config digest under the
# classic image store and the manifest digest under the containerd one, so a
# build host and a target host on different stores disagree about the identity
# of a byte-identical image. Both digests come out of this layout, so record
# both and let the target match whichever its store reports.
ARCHIVE_INDEX="$(<"${IMAGE_LAYOUT_DIR}/index.json")"
image_manifest_digest() {
  ARCHIVE_INDEX="${ARCHIVE_INDEX}" IMAGE_REF="$1" node -e '
    const index = JSON.parse(process.env.ARCHIVE_INDEX);
    const ref = process.env.IMAGE_REF;
    const matches = (index.manifests ?? []).filter((manifest) => {
      const name = manifest.annotations?.["io.containerd.image.name"] ?? "";
      return name === ref || name.endsWith("/" + ref);
    });
    if (matches.length !== 1) {
      process.stderr.write(
        `expected exactly one archive manifest for ${ref}, found ${matches.length}\n`,
      );
      process.exit(1);
    }
    process.stdout.write(matches[0].digest);
  '
}
APP_MANIFEST_ID="$(image_manifest_digest "${APP_IMAGE}")"
WORKER_MANIFEST_ID="$(image_manifest_digest "${WORKER_IMAGE}")"
for digest in "${APP_IMAGE_ID}" "${WORKER_IMAGE_ID}" "${APP_MANIFEST_ID}" "${WORKER_MANIFEST_ID}"; do
  if [[ ! "${digest}" =~ ^sha256:[a-f0-9]{64}$ ]]; then
    echo "ERROR: computed image digest is not a sha256 digest: ${digest}" >&2
    exit 1
  fi
done

ANSIBLE_CONFIG="${SCRIPT_DIR}/ansible.cfg" ansible-playbook \
  -i "${INVENTORY_PATH}" \
  "${SCRIPT_DIR}/deploy.yml" \
  --extra-vars "sprout_release_id=${RELEASE_ID}" \
  --extra-vars "sprout_image_layout_src=${IMAGE_LAYOUT_DIR}" \
  --extra-vars "sprout_image_layout_sha256=${IMAGE_LAYOUT_SHA256}" \
  --extra-vars "sprout_app_image=${APP_IMAGE}" \
  --extra-vars "sprout_worker_image=${WORKER_IMAGE}" \
  --extra-vars "sprout_app_image_id=${APP_IMAGE_ID}" \
  --extra-vars "sprout_worker_image_id=${WORKER_IMAGE_ID}" \
  --extra-vars "sprout_app_manifest_id=${APP_MANIFEST_ID}" \
  --extra-vars "sprout_worker_manifest_id=${WORKER_MANIFEST_ID}"
