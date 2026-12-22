#!/bin/sh
set -eu

real_rg="${SPROUT_RG_BINARY:-/usr/bin/rg}"

if [ "${CLAUDECODE:-}" = "1" ] && [ -S /proc/self/fd/0 ]; then
    exec "${real_rg}" "$@" </dev/null
fi

exec "${real_rg}" "$@"
