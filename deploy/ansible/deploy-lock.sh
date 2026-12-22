#!/usr/bin/env bash

acquire_sprout_deploy_lock() {
  local lock_directory="${1:?deployment lock directory is required}"
  install -d -m 0700 -- "${lock_directory}"
  exec {SPROUT_DEPLOY_LOCK_FD}>"${lock_directory}/deploy.lock"
  if ! flock --nonblock "${SPROUT_DEPLOY_LOCK_FD}"; then
    echo "ERROR: another Sprout deployment is active on this controller; wait for it to finish" >&2
    return 75
  fi
}
