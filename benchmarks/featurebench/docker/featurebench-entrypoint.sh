#!/usr/bin/env bash
set -euo pipefail

if [[ -f /opt/miniconda3/etc/profile.d/conda.sh ]]; then
  source /opt/miniconda3/etc/profile.d/conda.sh
  conda activate testbed
fi
if [[ -f /opt/featurebench/runtime-env.sh ]]; then
  source /opt/featurebench/runtime-env.sh
fi
exec /usr/local/bin/docker-entrypoint.sh "$@"
