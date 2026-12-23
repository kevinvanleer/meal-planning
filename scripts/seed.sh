#!/usr/bin/env bash
set -euo pipefail

project=cumin-meals-6699
region=us-central1
household="${SEED_HOUSEHOLD_NAME:-Van Leer family}"
owners="${SEED_OWNER_EMAILS:-$(gcloud config get-value account 2>/dev/null)}"

image="$(gcloud run services describe cumin --project "$project" --region "$region" \
  --format='value(template.containers[0].image)')"

gcloud run jobs deploy cumin-seed \
  --project "$project" \
  --region "$region" \
  --image "$image" \
  --service-account "cumin-run@${project}.iam.gserviceaccount.com" \
  --set-cloudsql-instances "${project}:${region}:cumin" \
  --set-secrets "DATABASE_URL=database-url:latest" \
  --set-env-vars "^##^NODE_ENV=production##GOOGLE_CLOUD_PROJECT=${project}##VERTEX_LOCATION=global##SEED_HOUSEHOLD_NAME=${household}##SEED_OWNER_EMAILS=${owners}" \
  --command node \
  --args src/tools/seed-prototype.ts \
  --max-retries 0 \
  --task-timeout 30m \
  --memory 512Mi \
  --execute-now \
  --wait
