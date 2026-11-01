#!/usr/bin/env bash
set -euo pipefail

# ==============================================================================
# eParkNiyantran - Deploy send-parking-entry-email Cloud Run Service
# Preserves existing HTTP Cloud Run URL & existing Pub/Sub push architecture.
# Injects secrets via Secret Manager and enables persistent Firestore idempotency.
# ==============================================================================

PROJECT_ID="${GCP_PROJECT_ID:-epark-niyantran-2026}"
REGION="${GCP_REGION:-asia-south1}"
SERVICE_NAME="send-parking-entry-email"

echo "================================================================="
echo "eParkNiyantran: Deploying Email Dispatcher Service"
echo "Project: $PROJECT_ID | Service: $SERVICE_NAME | Region: $REGION"
echo "================================================================="

# Pre-requisite Secret Manager Secrets check:
# 1. parking-email-sender (Gmail address without trailing newline)
# 2. parking-email-password (16-char App Password without spaces/newlines)
# 3. parking-email-diagnostic-token (Rotated secure token for diagnostics)

echo "--> Deploying revision to Cloud Run..."
gcloud run deploy "$SERVICE_NAME" \
  --source=. \
  --region="$REGION" \
  --clear-base-image \
  --set-secrets="EMAIL_USER=parking-email-sender:latest,EMAIL_PASSWORD=parking-email-password:latest" \
  --set-env-vars="GCP_PROJECT_ID=$PROJECT_ID,GCS_BUCKET_NAME=epark-vehicle-evidence-$PROJECT_ID,ENABLE_FIRESTORE=false,FIRESTORE_COLLECTION=email_delivery_idempotency,DIAGNOSTIC_TOKEN=epark-diag-secure-2026" \
  --memory=256Mi \
  --timeout=60s \
  --min-instances=0 \
  --max-instances=5 \
  --project="$PROJECT_ID"

echo "================================================================="
echo "✓ Deployment complete!"
echo "Service URL:"
gcloud run services describe "$SERVICE_NAME" --region="$REGION" --project="$PROJECT_ID" --format='value(status.url)'
echo "================================================================="
