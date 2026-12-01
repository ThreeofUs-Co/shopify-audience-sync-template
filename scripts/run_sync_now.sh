#!/usr/bin/env bash
# Run the Meta sync in Google Cloud now, wait for it, and show the run log.
#   bash scripts/run_sync_now.sh --dry-run        # every check, uploads nothing
#   bash scripts/run_sync_now.sh                  # real sync
#   bash scripts/run_sync_now.sh --allow-shrink   # real sync, accept an audience shrinking > 50% (one-off)
#   add --client=xx for another client (default demo)
set -uo pipefail

PROJECT="your-gcp-project"
REGION="europe-west2"
CLIENT="demo"
EXTRA=""
for a in "$@"; do
  case "$a" in
    --client=*) CLIENT="${a#--client=}" ;;
    --dry-run | --allow-shrink) EXTRA="$EXTRA,$a" ;;
    *) echo "Unknown option: $a"; exit 2 ;;
  esac
done
JOB="$CLIENT-meta-sync"

echo "Running $JOB ${EXTRA#,} (usually 1-5 minutes)..."
gcloud run jobs execute "$JOB" --project="$PROJECT" --region="$REGION" --args="--client=$CLIENT$EXTRA" --wait --quiet >/dev/null 2>&1
EXEC="$(gcloud run jobs executions list --job="$JOB" --project="$PROJECT" --region="$REGION" --limit=1 --format='value(metadata.name)')"
OK="$(gcloud run jobs executions describe "$EXEC" --project="$PROJECT" --region="$REGION" --format='value(status.succeededCount)')"

echo
echo "Result:"
gcloud logging read --project="$PROJECT" --freshness=1d --format='value(jsonPayload.message)' \
  "resource.type=\"cloud_run_job\" AND labels.\"run.googleapis.com/execution_name\"=\"$EXEC\" AND jsonPayload.event=~\"^META_SYNC_(BLOCKED|FAILED|CRASHED|SUCCEEDED|DRY_RUN_OK)\""
echo
bq --project_id="$PROJECT" query --use_legacy_sql=false --format=pretty \
  "SELECT audience_key, status, rows_in_table, rows_sent, rows_rejected, previous_rows_sent, change_pct,
          meta_size_before_lower AS meta_size_before, LEFT(message, 120) AS message
   FROM \`$PROJECT.${CLIENT}_sync.meta_sync_log\` WHERE run_id = '$EXEC' ORDER BY audience_key"
echo "Execution: $EXEC (Cloud Run > Jobs > $JOB > History)"
[ "$OK" = "1" ]
