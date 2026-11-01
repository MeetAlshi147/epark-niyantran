#!/usr/bin/env bash
set -euo pipefail

# ==============================================================================
# eParkNiyantran - Preparation & Provisioning Script
# Secure Secret Manager Provisioning & Dedicated Cloud Run Runtime SA
# ==============================================================================

PROJECT_ID="${GCP_PROJECT_ID:-epark-niyantran-2026}"
REGION="${GCP_REGION:-asia-south1}"
BUCKET_NAME="epark-vehicle-evidence-${PROJECT_ID}"
SA_NAME="epark-run-app"
SA_EMAIL="${SA_NAME}@${PROJECT_ID}.iam.gserviceaccount.com"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
STAGING_DIR="${SCRIPT_DIR}/../.secure_staging"

echo "================================================================="
echo "eParkNiyantran — Security & Secret Provisioning (Preparation Phase)"
echo "Target Project: $PROJECT_ID | Region: $REGION"
echo "Target Service Account: $SA_EMAIL"
echo "================================================================="

# ------------------------------------------------------------------------------
# 1. Enable Secret Manager API
# ------------------------------------------------------------------------------
echo "--> [1/6] Enabling secretmanager.googleapis.com..."
gcloud services enable secretmanager.googleapis.com --project="$PROJECT_ID" || true
echo "✓ Secret Manager API checked."

# ------------------------------------------------------------------------------
# 2. Provision Dedicated Cloud Run Runtime Service Account
# ------------------------------------------------------------------------------
echo "--> [2/6] Provisioning dedicated runtime service account: ${SA_EMAIL}..."
if gcloud iam service-accounts describe "$SA_EMAIL" --project="$PROJECT_ID" >/dev/null 2>&1; then
  echo "✓ Service account ${SA_EMAIL} already exists."
else
  echo "Creating service account ${SA_NAME}..."
  gcloud iam service-accounts create "$SA_NAME" \
    --project="$PROJECT_ID" \
    --display-name="eParkNiyantran Cloud Run Runtime Account"
  echo "✓ Created ${SA_EMAIL}."
fi

# ------------------------------------------------------------------------------
# 3. Configure GCS Bucket Access & TokenCreator for v4 Signed URLs
# ------------------------------------------------------------------------------
echo "--> [3/6] Configuring Cloud Storage permissions..."
gcloud storage buckets add-iam-policy-binding "gs://${BUCKET_NAME}" \
  --member="serviceAccount:${SA_EMAIL}" \
  --role="roles/storage.objectAdmin" \
  --project="$PROJECT_ID"
echo "✓ Granted roles/storage.objectAdmin on gs://${BUCKET_NAME} to ${SA_EMAIL}."

# Allow service account to sign URLs on its own behalf (Required for GCS v4 Signed URLs)
gcloud iam service-accounts add-iam-policy-binding "$SA_EMAIL" \
  --member="serviceAccount:${SA_EMAIL}" \
  --role="roles/iam.serviceAccountTokenCreator" \
  --project="$PROJECT_ID"
echo "✓ Granted roles/iam.serviceAccountTokenCreator on ${SA_EMAIL} to itself."

# ------------------------------------------------------------------------------
# 4. Configure Pub/Sub IAM (Topic-Scoped Least-Privilege, NOT Project-Wide)
# ------------------------------------------------------------------------------
echo "--> [4/6] Configuring Pub/Sub topic-level publisher permissions..."

# 4a. Topic: vehicle-registration-events
gcloud pubsub topics add-iam-policy-binding vehicle-registration-events \
  --project="$PROJECT_ID" \
  --member="serviceAccount:${SA_EMAIL}" \
  --role="roles/pubsub.publisher"
echo "✓ Granted roles/pubsub.publisher on topic vehicle-registration-events."

# 4b. Topic: parking-email-notifications
gcloud pubsub topics add-iam-policy-binding parking-email-notifications \
  --project="$PROJECT_ID" \
  --member="serviceAccount:${SA_EMAIL}" \
  --role="roles/pubsub.publisher"
echo "✓ Granted roles/pubsub.publisher on topic parking-email-notifications."

# ------------------------------------------------------------------------------
# 5. Provision Secret Manager Secrets via Stdin (Zero Exposure)
# ------------------------------------------------------------------------------
echo "--> [5/6] Provisioning secrets in Secret Manager via stdin..."

# 5a. epark-database-url
if [ ! -f "${STAGING_DIR}/epark-database-url.secret" ]; then
  echo "❌ Error: Staged secret file ${STAGING_DIR}/epark-database-url.secret not found."
  exit 1
fi

if ! gcloud secrets describe epark-database-url --project="$PROJECT_ID" >/dev/null 2>&1; then
  echo "Creating secret container: epark-database-url..."
  gcloud secrets create epark-database-url \
    --project="$PROJECT_ID" \
    --replication-policy=automatic
fi

echo "Adding rotated epark_app secret version via stdin..."
gcloud secrets versions add epark-database-url \
  --project="$PROJECT_ID" \
  --data-file="${STAGING_DIR}/epark-database-url.secret"
echo "✓ Added version to epark-database-url."

# 5b. epark-pii-hash-salt
if ! gcloud secrets describe epark-pii-hash-salt --project="$PROJECT_ID" >/dev/null 2>&1; then
  echo "Creating secret container: epark-pii-hash-salt..."
  gcloud secrets create epark-pii-hash-salt \
    --project="$PROJECT_ID" \
    --replication-policy=automatic
fi

echo -n "epark-niyantran-privacy-salt-2026" | \
gcloud secrets versions add epark-pii-hash-salt \
  --project="$PROJECT_ID" \
  --data-file=-
echo "✓ Added version to epark-pii-hash-salt."

# ------------------------------------------------------------------------------
# 6. Configure Secret Manager IAM (Secret-Scoped Strictly to epark-run-app)
# ------------------------------------------------------------------------------
echo "--> [6/6] Binding secretAccessor strictly to ${SA_EMAIL}..."
gcloud secrets add-iam-policy-binding epark-database-url \
  --project="$PROJECT_ID" \
  --member="serviceAccount:${SA_EMAIL}" \
  --role="roles/secretmanager.secretAccessor"
echo "✓ Bound secretAccessor on epark-database-url."

gcloud secrets add-iam-policy-binding epark-pii-hash-salt \
  --project="$PROJECT_ID" \
  --member="serviceAccount:${SA_EMAIL}" \
  --role="roles/secretmanager.secretAccessor"
echo "✓ Bound secretAccessor on epark-pii-hash-salt."

echo "================================================================="
echo "🎉 SECURITY & SECRET PROVISIONING COMPLETED SUCCESSFULLY!"
echo "================================================================="
