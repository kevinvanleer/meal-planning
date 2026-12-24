#!/usr/bin/env bash
set -euo pipefail

gcloud run jobs execute cumin-nutrition \
  --project cumin-meals-6699 \
  --region us-central1 \
  --wait
