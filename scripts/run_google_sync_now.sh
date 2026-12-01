#!/usr/bin/env bash
# Run the Google Ads Customer Match sync immediately via Cloud Run.
# Usage: bash scripts/run_google_sync_now.sh --client=demo
set -euo pipefail

PROJECT=your-gcp-project
REGION=europe-west2
JOB=google-audiences-sync
CLIENT=""
DRY_RUN=""

for arg in "$@"; do
  case $arg in
    --client=*) CLIENT="${arg#*=}" ;;
    --dry-run)  DRY_RUN="--dry-run" ;;
  esac
done

if [[ -z "$CLIENT" ]]; then
  echo "Usage: bash scripts/run_google_sync_now.sh --client=demo [--dry-run]" >&2
  exit 1
fi

ARGS="--client=${CLIENT}"
[[ -n "$DRY_RUN" ]] && ARGS="${ARGS},--dry-run"

echo "Running ${JOB} for client '${CLIENT}'${DRY_RUN:+ (dry-run)}..."
gcloud run jobs execute "${JOB}" \
  --region="${REGION}" \
  --project="${PROJECT}" \
  --args="${ARGS}" \
  --wait

echo "Done. Check logs: https://console.cloud.google.com/run/jobs/${JOB}/executions?project=${PROJECT}"
