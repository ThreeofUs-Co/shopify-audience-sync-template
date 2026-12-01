#!/usr/bin/env bash
# Run the audience workflow in Google Cloud right now, using the latest code on GitHub `main`.
# Use after a late Shopify load, or to apply a pushed change without waiting for 06:00.
#   bash scripts/run_cloud_now.sh          # client demo
#   bash scripts/run_cloud_now.sh <client> # another client
set -euo pipefail

CLIENT="${1:-demo}"
PROJECT="your-gcp-project"
REGION="europe-west2"
REPO="projects/$PROJECT/locations/$REGION/repositories/shopify-audience-sync"
SA="dataform-audiences@$PROJECT.iam.gserviceaccount.com"
API="https://dataform.googleapis.com/v1"

TOKEN="$(gcloud auth print-access-token)"
call() { curl -sS -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" -H "x-goog-user-project: $PROJECT" "$@"; }
field() { python3 -c "import json,sys; d=json.load(sys.stdin); print(d.get('$1') or json.dumps(d))"; }

echo "Compiling latest code from GitHub for client '$CLIENT'..."
COMPILATION="$(call -X POST "$API/$REPO/compilationResults" \
  -d "{\"releaseConfig\": \"$REPO/releaseConfigs/$CLIENT-daily\"}" | field name)"
case "$COMPILATION" in projects/*) ;; *) echo "Compile failed: $COMPILATION"; exit 1 ;; esac

echo "Starting run..."
RUN="$(call -X POST "$API/$REPO/workflowInvocations" \
  -d "{\"compilationResult\": \"$COMPILATION\", \"invocationConfig\": {\"serviceAccount\": \"$SA\"}}" | field name)"
case "$RUN" in projects/*) ;; *) echo "Could not start: $RUN"; exit 1 ;; esac

for _ in $(seq 1 60); do
  STATE="$(call "$API/$RUN" | field state)"
  [ "$STATE" != "RUNNING" ] && break
  sleep 10
done
echo "Finished: $STATE"
echo "Details: BigQuery > Dataform > shopify-audience-sync > Workflow execution logs"
[ "$STATE" = "SUCCEEDED" ]
