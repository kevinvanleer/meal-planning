#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."
GOOGLE_OAUTH_ACCESS_TOKEN="$(gcloud auth print-access-token)"
export GOOGLE_OAUTH_ACCESS_TOKEN

admins="${ADMIN_EMAILS:-${TF_VAR_admin_emails:-}}"
if [[ -z "$admins" ]]; then
  admins="$(terraform -chdir=terraform output -json 2>/dev/null | jq -r '.admin_emails.value // empty' 2>/dev/null || true)"
fi
export TF_VAR_admin_emails="${admins:-$(gcloud config get-value account 2>/dev/null)}"

exec terraform -chdir=terraform "$@"
