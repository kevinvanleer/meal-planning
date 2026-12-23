#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."

project=cumin-meals-6699
region=us-central1
state_bucket="gs://${project}-tfstate"
firebase_tools=firebase-tools@16.0.1
tf=scripts/tf.sh

gcloud services enable --project "$project" \
  serviceusage.googleapis.com cloudresourcemanager.googleapis.com iam.googleapis.com \
  iamcredentials.googleapis.com run.googleapis.com sqladmin.googleapis.com \
  secretmanager.googleapis.com artifactregistry.googleapis.com cloudbuild.googleapis.com \
  aiplatform.googleapis.com firebase.googleapis.com identitytoolkit.googleapis.com \
  storage.googleapis.com

if ! gcloud storage buckets describe "$state_bucket" --project "$project" >/dev/null 2>&1; then
  gcloud storage buckets create "$state_bucket" --project "$project" --location "$region" \
    --uniform-bucket-level-access --public-access-prevention
fi
gcloud storage buckets update "$state_bucket" --project "$project" --versioning

"$tf" init -input=false

tag="$(git rev-parse --short HEAD)"
if [[ -n "$(git status --porcelain -- Dockerfile .dockerignore server web db)" ]]; then
  tag="${tag}-$(date +%Y%m%d%H%M%S)"
fi
image="${region}-docker.pkg.dev/${project}/cumin/app:${tag}"

"$tf" apply -input=false -auto-approve -var "image=${image}" \
  -target=google_artifact_registry_repository.cumin \
  -target=google_secret_manager_secret.instacart_api_key \
  -target=data.google_firebase_web_app_config.cumin

web_env=web/.env.production
: >"$web_env"
for pair in API_KEY:api_key AUTH_DOMAIN:auth_domain PROJECT_ID:project_id APP_ID:app_id; do
  value="$("$tf" output -raw "firebase_${pair##*:}")"
  printf 'VITE_FIREBASE_%s=%s\n' "${pair%%:*}" "$value" >>"$web_env"
done

gcloud builds submit --project "$project" --ignore-file=.dockerignore --tag "$image" .

instacart_version="$(gcloud secrets versions list instacart-api-key --project "$project" \
  --filter=state=enabled --limit=1 --format='value(name)')"
if [[ -z "$instacart_version" ]]; then
  tr -d '\r\n' <www/.instacart-api-key |
    gcloud secrets versions add instacart-api-key --project "$project" --data-file=-
fi

"$tf" apply -input=false -auto-approve -var "image=${image}"

support_email="${SUPPORT_EMAIL:-$(gcloud config get-value account)}"
auth_dir="$(mktemp -d)"
trap 'rm -rf "$auth_dir"' EXIT
cat >"$auth_dir/firebase.json" <<JSON
{
  "auth": {
    "providers": {
      "googleSignIn": {
        "oAuthBrandDisplayName": "Cumin",
        "supportEmail": "${support_email}",
        "authorizedRedirectUris": ["https://${project}.firebaseapp.com/__/auth/handler"]
      }
    }
  }
}
JSON
(cd "$auth_dir" && npx --yes "$firebase_tools" deploy --only auth --project "$project" --non-interactive)

"$tf" output -raw service_url
printf '\n'
