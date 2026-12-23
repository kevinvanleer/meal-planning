#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."
GOOGLE_OAUTH_ACCESS_TOKEN="$(gcloud auth print-access-token)"
export GOOGLE_OAUTH_ACCESS_TOKEN
exec terraform -chdir=terraform "$@"
