#!/usr/bin/env bash
set -euo pipefail

project=cumin-meals-6699
region=us-central1
household="${SEED_HOUSEHOLD_NAME:-Van Leer family}"
owners="${SEED_OWNER_EMAILS:-$(gcloud config get-value account 2>/dev/null)}"

gcloud run jobs execute cumin-seed \
  --project "$project" \
  --region "$region" \
  --update-env-vars "^##^SEED_HOUSEHOLD_NAME=${household}##SEED_OWNER_EMAILS=${owners}" \
  --wait
