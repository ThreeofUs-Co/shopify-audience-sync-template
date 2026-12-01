#!/usr/bin/env bash
# Build the sync/ code and deploy it to the two Cloud Run jobs. Run after changing anything in sync/
# (including config/<client>.yaml), once it's committed.
#   bash scripts/deploy_sync.sh          # client demo
#   bash scripts/deploy_sync.sh <client>
set -euo pipefail

CLIENT="${1:-demo}"
PROJECT="your-gcp-project"
REGION="europe-west2"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SECRET="$(awk '/^meta_token_secret:/ {print $2}' "$ROOT/sync/config/$CLIENT.yaml")"
SYNC_SA="meta-sync@$PROJECT.iam.gserviceaccount.com"
G="--project=$PROJECT --region=$REGION --quiet"

echo "Building and deploying $CLIENT-meta-sync (takes a few minutes)..."
gcloud run jobs deploy "$CLIENT-meta-sync" $G --source="$ROOT/sync" \
  --service-account="$SYNC_SA" --set-secrets="META_TOKEN=$SECRET:latest" \
  --args="--client=$CLIENT" --task-timeout=3h --max-retries=0 --memory=1Gi --cpu=1 \
  --labels="client=$CLIENT,app=meta-sync"

IMAGE="$(gcloud run jobs describe "$CLIENT-meta-sync" $G --format='value(spec.template.spec.template.spec.containers[0].image)')"
echo "Deploying $CLIENT-meta-sync-watchdog (same code, no Meta token)..."
gcloud run jobs deploy "$CLIENT-meta-sync-watchdog" $G --image="$IMAGE" \
  --service-account="$SYNC_SA" --args="--client=$CLIENT,--watchdog" \
  --task-timeout=10m --max-retries=0 --memory=512Mi --cpu=1 \
  --labels="client=$CLIENT,app=meta-sync"
echo "Deployed: $IMAGE"
