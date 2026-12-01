#!/usr/bin/env bash
# One-time setup of the weekly Meta sync for a client (safe to re-run: skips what exists).
#   bash scripts/setup_sync.sh          # client demo
#   bash scripts/setup_sync.sh <client>
#
# Creates: service accounts meta-sync + sync-scheduler, the <client>_sync dataset and run
# log table, all permissions, the two Cloud Run jobs, the two schedules (PAUSED), and two alerts.
set -euo pipefail

CLIENT="${1:-demo}"
PROJECT="your-gcp-project"
REGION="europe-west2"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
CONFIG="$ROOT/sync/config/$CLIENT.yaml"
SECRET="$(awk '/^meta_token_secret:/ {print $2}' "$CONFIG")"
SYNC_SA="meta-sync@$PROJECT.iam.gserviceaccount.com"
SCHED_SA="sync-scheduler@$PROJECT.iam.gserviceaccount.com"
CHANNEL="projects/$PROJECT/notificationChannels/YOUR_CHANNEL_ID"
JOB="$CLIENT-meta-sync"
WATCHDOG="$CLIENT-meta-sync-watchdog"
G="--project=$PROJECT --quiet"

echo "1/7 Service accounts"
gcloud iam service-accounts describe "$SYNC_SA" $G >/dev/null 2>&1 ||
  gcloud iam service-accounts create meta-sync $G --display-name="Meta audience sync (reads demo_audiences, uploads to Meta)"
gcloud iam service-accounts describe "$SCHED_SA" $G >/dev/null 2>&1 ||
  gcloud iam service-accounts create sync-scheduler $G --display-name="Starts the Meta sync jobs (Cloud Scheduler)"

echo "2/7 Run log dataset and table (${CLIENT}_sync)"
bq --project_id="$PROJECT" --location="$REGION" mk --dataset \
  --description="Meta sync run log. No personal data." "$PROJECT:${CLIENT}_sync" 2>/dev/null || echo "  dataset exists"
bq --project_id="$PROJECT" mk --table --description="One row per audience per Meta sync run" \
  "$PROJECT:${CLIENT}_sync.meta_sync_log" \
  run_id:STRING,run_at:TIMESTAMP,client:STRING,mode:STRING,audience_key:STRING,table_name:STRING,meta_audience_id:STRING,meta_audience_name:STRING,status:STRING,rows_in_table:INTEGER,rows_sent:INTEGER,rows_received:INTEGER,rows_rejected:INTEGER,batches:INTEGER,session_id:STRING,previous_rows_sent:INTEGER,change_pct:FLOAT,meta_size_before_lower:INTEGER,meta_size_before_upper:INTEGER,message:STRING,meta_response:STRING \
  2>/dev/null || echo "  table exists"

echo "3/7 Permissions for meta-sync"
grant() { # grant <dataset> <READER|WRITER>
  local tmp; tmp="$(mktemp)"
  bq --project_id="$PROJECT" show --format=prettyjson "$1" > "$tmp"
  python3 - "$tmp" "$2" "$SYNC_SA" <<'EOF'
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
grant "${CLIENT}_audiences" READER
grant "${CLIENT}_sync" WRITER
gcloud projects add-iam-policy-binding "$PROJECT" --member="serviceAccount:$SYNC_SA" \
  --role=roles/bigquery.jobUser --condition=None --quiet >/dev/null && echo "  project: BigQuery Job User"
gcloud secrets add-iam-policy-binding "$SECRET" $G --member="serviceAccount:$SYNC_SA" \
  --role=roles/secretmanager.secretAccessor >/dev/null && echo "  secret $SECRET: Secret Accessor"

echo "4/7 Build and deploy the jobs"
bash "$ROOT/scripts/deploy_sync.sh" "$CLIENT"

echo "5/7 sync-scheduler may start the two jobs (nothing else)"
for j in "$JOB" "$WATCHDOG"; do
  gcloud run jobs add-iam-policy-binding "$j" --region="$REGION" $G \
    --member="serviceAccount:$SCHED_SA" --role=roles/run.invoker >/dev/null && echo "  $j: Cloud Run Invoker"
done

echo "6/7 Schedules (created PAUSED)"
schedule() { # schedule <name> <cron> <job> <description>
  if ! gcloud scheduler jobs describe "$1" --location="$REGION" $G >/dev/null 2>&1; then
    gcloud scheduler jobs create http "$1" --location="$REGION" $G \
      --schedule="$2" --time-zone="Europe/London" --description="$4" \
      --uri="https://run.googleapis.com/v2/projects/$PROJECT/locations/$REGION/jobs/$3:run" --http-method=POST \
      --oauth-service-account-email="$SCHED_SA" --oauth-token-scope="https://www.googleapis.com/auth/cloud-platform" >/dev/null
    gcloud scheduler jobs pause "$1" --location="$REGION" $G >/dev/null
    echo "  $1 ($2) created, paused"
  else
    echo "  $1 exists (state: $(gcloud scheduler jobs describe "$1" --location="$REGION" $G --format='value(state)'))"
  fi
}
schedule "$CLIENT-meta-sync-weekly" "30 6 * * 1" "$JOB" "Weekly Meta audience sync (Mondays 06:30 London)"
schedule "$CLIENT-meta-sync-watchdog" "0 9 * * 2" "$WATCHDOG" "Alerts if the Meta sync didn't complete this week (Tuesdays 09:00)"

echo "7/7 Alerts (email via your Cloud Monitoring notification channel)"
TOKEN="$(gcloud auth print-access-token)"
call() { curl -sS -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" -H "x-goog-user-project: $PROJECT" "$@"; }
EXISTING="$(call "https://monitoring.googleapis.com/v3/projects/$PROJECT/alertPolicies" |
  python3 -c 'import json,sys; [print(p["displayName"]) for p in json.load(sys.stdin).get("alertPolicies", [])]')"
alert() { # alert <title> <job> <what to do>
  if grep -qxF "$1" <<<"$EXISTING"; then echo "  '$1' exists"; return; fi
  local pol; pol="$(mktemp)"
  python3 - "$1" "$2" "$3" "$CHANNEL" <<'EOF' > "$pol"
import json, sys
title, job, doc, channel = sys.argv[1:]
# Alert when a job execution ends as "failed" (same method as the working Shopify alert).
# The job exits with failure whenever it is blocked, fails or crashes (watchdog: no sync this week).
# Note: A new alert policy may not fire for the first few minutes, so wait ~10 minutes before testing a new one.
print(json.dumps({
  "displayName": title, "combiner": "OR", "severity": "ERROR",
  "conditions": [{"displayName": title.replace(" (shopify-audience-sync)", ""), "conditionThreshold": {
    "filter": f'resource.type="cloud_run_job" AND resource.labels.job_name="{job}" '
              'AND metric.type="run.googleapis.com/job/completed_execution_count" AND metric.labels.result="failed"',
    "comparison": "COMPARISON_GT", "duration": "0s", "trigger": {"count": 1},
    "aggregations": [{"alignmentPeriod": "300s", "perSeriesAligner": "ALIGN_SUM"}]}}],
  "alertStrategy": {"autoClose": "86400s"},
  "notificationChannels": [channel],
  "documentation": {"mimeType": "text/markdown", "content": doc},
}))
EOF
  call -X POST "https://monitoring.googleapis.com/v3/projects/$PROJECT/alertPolicies" -d @"$pol" |
    python3 -c 'import json,sys; d=json.load(sys.stdin); print("  created:", d.get("displayName") or d)'
  rm -f "$pol"
}
alert "Meta sync failed or blocked (shopify-audience-sync)" "$JOB" \
  "A run of the weekly Meta sync ($JOB) failed or was stopped by a safety check. Blocked runs upload nothing. The reason is in the run log (${CLIENT}_sync.meta_sync_log, message column) and in Cloud Run > Jobs > $JOB > History > Logs. See SETUP.md, 'Meta sync: when an alert fires'."
alert "Meta sync didn't run this week (shopify-audience-sync)" "$WATCHDOG" \
  "The Tuesday check found no complete Meta sync since Monday 00:00. Check Cloud Scheduler ($CLIENT-meta-sync-weekly) and Cloud Run > Jobs > $JOB > History. See SETUP.md, 'Meta sync: when an alert fires'."

echo "Done. Both schedules are PAUSED. Dry run: bash scripts/run_sync_now.sh --dry-run"
