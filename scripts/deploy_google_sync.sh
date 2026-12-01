#!/usr/bin/env bash
# Deploy the Google Ads Customer Match sync job to Cloud Run.
# Usage: bash scripts/deploy_google_sync.sh
# Safe to re-run; updates the job and its IAM bindings in place.
set -euo pipefail

PROJECT=your-gcp-project
REGION=europe-west2
JOB=google-audiences-sync
SA=google-sync@${PROJECT}.iam.gserviceaccount.com
IMAGE=${REGION}-docker.pkg.dev/${PROJECT}/cloud-run-source-deploy/${JOB}
CLIENTS=(demo)   # add your client keys here
SECRET=google-ads-oauth-credentials

echo "=== Google sync deploy: ${PROJECT} / ${REGION} ==="

# 1. Service account
if ! gcloud iam service-accounts describe "${SA}" --project="${PROJECT}" &>/dev/null; then
  echo "Creating service account ${SA}..."
  gcloud iam service-accounts create google-sync \
    --display-name="Google Audiences Sync" \
    --project="${PROJECT}"
fi

# 2. IAM: BQ reader on each client's audiences dataset
TMPFILE=$(mktemp /tmp/bq-acl-XXXXXX.json)
trap 'rm -f "$TMPFILE"' EXIT
for CLIENT in "${CLIENTS[@]}"; do
  DS=${CLIENT}_audiences
  echo "Granting BQ READER on ${DS} to ${SA}..."
  bq show --format=prettyjson "${PROJECT}:${DS}" | python3 -c "
import json, sys
p = json.load(sys.stdin)
acl = p.get('access', [])
entry = {'role': 'READER', 'userByEmail': '${SA}'}
if entry not in acl:
    acl.append(entry)
p['access'] = acl
print(json.dumps(p))
" > "$TMPFILE"
  bq update --source "$TMPFILE" "${PROJECT}:${DS}"
done

# 3. Secret Manager: create placeholder if absent, then grant access
if ! gcloud secrets describe "${SECRET}" --project="${PROJECT}" &>/dev/null; then
  echo "Creating placeholder secret ${SECRET} (populate with OAuth credentials before first run)..."
  printf 'placeholder' | gcloud secrets create "${SECRET}" \
    --data-file=- --project="${PROJECT}"
fi
echo "Granting Secret Manager access to ${SA}..."
gcloud secrets add-iam-policy-binding "${SECRET}" \
  --project="${PROJECT}" \
  --member="serviceAccount:${SA}" \
  --role="roles/secretmanager.secretAccessor"

# 4. Build image
echo "Building container image..."
gcloud builds submit sync/google_sync \
  --tag="${IMAGE}" \
  --project="${PROJECT}"

# 5. Create / update Cloud Run job
echo "Deploying Cloud Run job ${JOB}..."
if gcloud run jobs describe "${JOB}" --region="${REGION}" --project="${PROJECT}" &>/dev/null; then
  UPDATE_OR_CREATE=update
else
  UPDATE_OR_CREATE=create
fi

gcloud run jobs "${UPDATE_OR_CREATE}" "${JOB}" \
  --image="${IMAGE}" \
  --region="${REGION}" \
  --project="${PROJECT}" \
  --service-account="${SA}" \
  --max-retries=1 \
  --task-timeout=30m

# 6. Failure alert (email). Skipped if it already exists.
CHANNEL="projects/${PROJECT}/notificationChannels/YOUR_CHANNEL_ID"
ALERT="Google sync failed or blocked (shopify-audience-sync)"
TOKEN="$(gcloud auth print-access-token)"
API="https://monitoring.googleapis.com/v3/projects/${PROJECT}/alertPolicies"
call() { curl -sS -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" -H "x-goog-user-project: ${PROJECT}" "$@"; }
if call "$API" | python3 -c 'import json,sys; sys.exit(0 if sys.argv[1] in [p["displayName"] for p in json.load(sys.stdin).get("alertPolicies", [])] else 1)' "$ALERT"; then
  echo "Alert '${ALERT}' exists."
else
  echo "Creating alert '${ALERT}'..."
  python3 - "$ALERT" "$JOB" "$CHANNEL" <<'EOF' > "$TMPFILE"
import json, sys
title, job, channel = sys.argv[1:]
print(json.dumps({
  "displayName": title, "combiner": "OR", "severity": "ERROR",
  "conditions": [{"displayName": "Google sync failed or blocked", "conditionThreshold": {
    "filter": f'resource.type="cloud_run_job" AND resource.labels.job_name="{job}" '
              'AND metric.type="run.googleapis.com/job/completed_execution_count" AND metric.labels.result="failed"',
    "comparison": "COMPARISON_GT", "duration": "0s", "trigger": {"count": 1},
    "aggregations": [{"alignmentPeriod": "300s", "perSeriesAligner": "ALIGN_SUM"}]}}],
  "alertStrategy": {"autoClose": "86400s"},
  "notificationChannels": [channel],
  "documentation": {"mimeType": "text/markdown", "content":
    f"A run of the weekly Google Customer Match sync ({job}, all clients) failed or was stopped by a safety check. "
    f"Blocked runs upload nothing. Find the client and reason in Cloud Run > Jobs > {job} > History > Logs "
    "(look for GOOGLE_SYNC_BLOCKED / GOOGLE_SYNC_CRASHED). See SETUP.md section 14."},
}))
EOF
  call -X POST "$API" -d @"$TMPFILE" | python3 -c 'import json,sys; d=json.load(sys.stdin); print("  created:", d["displayName"]) if "displayName" in d else sys.exit(f"  FAILED: {d}")'
fi

echo ""
echo "=== Done. Run with: bash scripts/run_google_sync_now.sh --client=demo ==="
