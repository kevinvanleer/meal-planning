#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."

project=cumin-meals-6699
region=us-central1
state_bucket="gs://${project}-tfstate"
tf=scripts/tf.sh

if ! gcloud storage buckets describe "$state_bucket" --project "$project" >/dev/null 2>&1; then
  gcloud storage buckets create "$state_bucket" --project "$project" --location "$region" \
    --uniform-bucket-level-access --public-access-prevention
fi
gcloud storage buckets update "$state_bucket" --project "$project" --versioning

"$tf" init -input=false

"$tf" apply -input=false -auto-approve -var image=unset -target=google_project_service.apis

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

browser_key="$(gcloud services api-keys list --project "$project" \
  --filter='displayName~"Browser key"' --limit=1 --format='value(name)')"
gcloud services api-keys update "$browser_key" \
  --api-target=service=identitytoolkit.googleapis.com \
  --api-target=service=securetoken.googleapis.com >/dev/null

token="$(gcloud auth print-access-token)"
google_idp="$(curl -fsS "https://identitytoolkit.googleapis.com/admin/v2/projects/${project}/defaultSupportedIdpConfigs" \
  -H "Authorization: Bearer ${token}" -H "x-goog-user-project: ${project}")"
if ! grep -q '"enabled": true' <<<"$google_idp"; then
  support_email="${SUPPORT_EMAIL:-$(gcloud config get-value account)}"
  app_id="$("$tf" output -raw firebase_app_id)"
  curl -fsS -X POST "https://firebase.googleapis.com/v1alpha/firebase:provisionFirebaseApp" \
    -H "Authorization: Bearer ${token}" -H "x-goog-user-project: ${project}" \
    -H 'Content-Type: application/json' \
    -d "{\"appNamespace\":\"${app_id}\",\"parent\":\"projects/${project}\",\"webInput\":{},\"firebaseAuthInput\":{\"googleSigninProviderMode\":\"PROVIDER_ENABLED\",\"googleSigninProviderConfig\":{\"publicDisplayName\":\"Cumin\",\"customerSupportEmail\":\"${support_email}\",\"oauthRedirectUris\":[\"https://${project}.firebaseapp.com/__/auth/handler\"]}}}" \
    >/dev/null
fi

"$tf" output -raw service_url
printf '\n'
