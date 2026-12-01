#!/usr/bin/env bash
# One-time setup for a NEW client (after adding its block to includes/clients.js and pushing).
# Creates its two datasets, gives the Dataform service account access, schedules it daily, and adds its "not refreshed" alert.
#   bash scripts/schedule_client.sh <client>     e.g. bash scripts/schedule_client.sh xy
set -euo pipefail

CLIENT="${1:?Usage: bash scripts/schedule_client.sh <client short code>}"
PROJECT="your-gcp-project"
REGION="europe-west2"
REPO="projects/$PROJECT/locations/$REGION/repositories/shopify-audience-sync"
SA="dataform-audiences@$PROJECT.iam.gserviceaccount.com"
API="https://dataform.googleapis.com/v1"
COMPILE_AT="${COMPILE_AT:-45 5 * * *}" # 05:45 London
RUN_AT="${RUN_AT:-0 6 * * *}"         # 06:00 London

TOKEN="$(gcloud auth print-access-token)"
call() { curl -sS -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" -H "x-goog-user-project: $PROJECT" "$@"; }

grant() { # grant <dataset> <READER|WRITER>
  local tmp; tmp="$(mktemp)"
  bq --project_id="$PROJECT" show --format=prettyjson "$1" > "$tmp"
  python3 - "$tmp" "$2" "$SA" <<'EOF'
import json, sys
path, role, sa = sys.argv[1:]
d = json.load(open(path))
if not any(a.get("userByEmail") == sa for a in d["access"]):
    d["access"].append({"role": role, "userByEmail": sa})
json.dump({"access": d["access"]}, open(path, "w"))
EOF
  bq --project_id="$PROJECT" update --source "$tmp" "$1" > /dev/null && echo "  $1: $2"
  rm -f "$tmp"
}

echo "1/4 Datasets (europe-west2)"
for ds in "${CLIENT}_staging" "${CLIENT}_audiences"; do
  bq --project_id="$PROJECT" --location="$REGION" mk --dataset "$PROJECT:$ds" 2>/dev/null && echo "  created $ds" || echo "  $ds already exists"
done

echo "2/4 Service account access"
grant "${CLIENT}_bronze" READER
grant "${CLIENT}_staging" WRITER
grant "${CLIENT}_audiences" WRITER

echo "3/4 Schedule"
# upsert <collection> <id> <json body> <fields to set if it already exists>
# Creates the config; if it already exists, updates it so the schedule is always set.
# Stops the script with Google's error message on any failure (never reports a false success).
upsert() {
  local out code
  out="$(call -w '\n%{http_code}' -X POST "$API/$REPO/$1?${1%s}Id=$2" -d "$3")"
  code="${out##*$'\n'}"
  if [ "$code" = "409" ]; then
    out="$(call -w '\n%{http_code}' -X PATCH "$API/$REPO/$1/$2?updateMask=$4" -d "$3")"
    code="${out##*$'\n'}"
  fi
  if [ "${code:0:1}" != "2" ]; then
    echo "  FAILED to set $2 (HTTP $code): ${out%$'\n'*}" >&2
    exit 1
  fi
}
check_schedule() { # check_schedule <collection> <id> <expected cron>
  local got
  got="$(call "$API/$REPO/$1/$2" | python3 -c 'import json,sys; print(json.load(sys.stdin).get("cronSchedule",""))')"
  if [ "$got" != "$3" ]; then echo "  FAILED: $2 schedule is '$got', expected '$3'" >&2; exit 1; fi
  echo "  $2 scheduled ($3, verified)"
}

upsert releaseConfigs "$CLIENT-daily" "{
  \"gitCommitish\": \"main\",
  \"codeCompilationConfig\": {\"vars\": {\"client\": \"$CLIENT\"}},
  \"cronSchedule\": \"$COMPILE_AT\", \"timeZone\": \"Europe/London\"}" \
  "gitCommitish,codeCompilationConfig,cronSchedule,timeZone"
check_schedule releaseConfigs "$CLIENT-daily" "$COMPILE_AT"

upsert workflowConfigs "$CLIENT-daily-run" "{
  \"releaseConfig\": \"$REPO/releaseConfigs/$CLIENT-daily\",
  \"invocationConfig\": {\"serviceAccount\": \"$SA\"},
  \"cronSchedule\": \"$RUN_AT\", \"timeZone\": \"Europe/London\"}" \
  "releaseConfig,invocationConfig,cronSchedule,timeZone"
check_schedule workflowConfigs "$CLIENT-daily-run" "$RUN_AT"

echo "4/4 'Audiences not refreshed' alert (emails if no scheduled run succeeds for 25 hours)"
METRIC="dataform_run_succeeded_$CLIENT"
if gcloud logging metrics describe "$METRIC" --project="$PROJECT" >/dev/null 2>&1; then
  echo "  log counter $METRIC exists"
else
  gcloud logging metrics create "$METRIC" --project="$PROJECT" --quiet \
    --description="Successful scheduled Dataform runs for client $CLIENT" \
    --log-filter="resource.type=\"dataform.googleapis.com/Repository\" AND jsonPayload.terminalState=\"SUCCEEDED\" AND jsonPayload.workflowConfigId=\"$CLIENT-daily-run\"" \
    >/dev/null && echo "  created log counter $METRIC"
fi
CHANNEL="projects/$PROJECT/notificationChannels/YOUR_CHANNEL_ID"
ALERT="Audiences not refreshed — $CLIENT (shopify-audience-sync)"
MON="https://monitoring.googleapis.com/v3/projects/$PROJECT/alertPolicies"
if call "$MON" | python3 -c 'import json,sys; sys.exit(0 if sys.argv[1] in [p["displayName"] for p in json.load(sys.stdin).get("alertPolicies", [])] else 1)' "$ALERT"; then
  echo "  alert '$ALERT' exists"
else
  pol="$(mktemp)"
  python3 - "$ALERT" "$CLIENT" "$METRIC" "$CHANNEL" <<'EOF' > "$pol"
import json, sys
title, client, metric, channel = sys.argv[1:]
print(json.dumps({
  "displayName": title, "combiner": "OR",
  "conditions": [{"displayName": f"No successful {client} audience run in 25 hours",
    "conditionPrometheusQueryLanguage": {
      "query": f"(sum(increase(logging_googleapis_com:user_{metric}[25h])) or vector(0)) < 1",
      "duration": "0s", "evaluationInterval": "300s"}}],
  "alertStrategy": {"autoClose": "86400s"},
  "notificationChannels": [channel],
  "documentation": {"mimeType": "text/markdown", "content":
    f"No Dataform audience run for {client} ({client}-daily-run) has succeeded in the last 25 hours, so the {client} "
    f"audiences are stale. Check BigQuery > Dataform > shopify-audience-sync > Workflow configurations > {client}-daily-run "
    f"for a scheduled-run error, then see SETUP.md section 5. To refresh now: bash scripts/run_cloud_now.sh {client}"},
}))
EOF
  call -X POST "$MON" -d @"$pol" | python3 -c 'import json,sys; d=json.load(sys.stdin); print("  created alert:", d["displayName"]) if "displayName" in d else sys.exit(f"  FAILED: {d}")'
  rm -f "$pol"
  echo "  Note: it emails once until the first scheduled 06:00 run succeeds, then clears itself."
fi

echo "Done. Test it now with: bash scripts/run_cloud_now.sh $CLIENT"
