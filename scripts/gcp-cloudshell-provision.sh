#!/usr/bin/env bash
# ==============================================================================
# eParkNiyantran - Google Cloud Shell Security & Secret Provisioning Script
# Run this directly in Google Cloud Shell as the Project Owner
# ==============================================================================
set -euo pipefail

PROJECT_ID="epark-niyantran-2026"
REGION="asia-south1"
SA_NAME="epark-run-app"
SA_EMAIL="${SA_NAME}@${PROJECT_ID}.iam.gserviceaccount.com"
BUCKET_NAME="epark-vehicle-evidence-${PROJECT_ID}"
PII_SALT="epark-niyantran-privacy-salt-2026"

echo "================================================================="
echo "eParkNiyantran — GCP Security & Secret Provisioning"
echo "Project: $PROJECT_ID | Region: $REGION"
echo "Target Service Account: $SA_EMAIL"
echo "================================================================="

# 1. Enable Secret Manager API
echo "--> [1/6] Ensuring secretmanager.googleapis.com is enabled..."
gcloud services enable secretmanager.googleapis.com --project="$PROJECT_ID"
echo "✓ Secret Manager API enabled."

# 2. Create Dedicated Cloud Run Runtime Service Account
echo "--> [2/6] Provisioning dedicated runtime service account: ${SA_EMAIL}..."
if gcloud iam service-accounts describe "$SA_EMAIL" --project="$PROJECT_ID" >/dev/null 2>&1; then
  echo "✓ Service account ${SA_EMAIL} already exists."
else
  gcloud iam service-accounts create "$SA_NAME" \
    --project="$PROJECT_ID" \
    --display-name="eParkNiyantran Cloud Run Runtime Account"
  echo "✓ Created ${SA_EMAIL}."
fi

# 3. Grant GCS Bucket Access & Token Creator for v4 Signed URLs
echo "--> [3/6] Configuring Cloud Storage permissions..."
gcloud storage buckets add-iam-policy-binding "gs://${BUCKET_NAME}" \
  --member="serviceAccount:${SA_EMAIL}" \
  --role="roles/storage.objectAdmin" \
  --project="$PROJECT_ID"
echo "✓ Granted roles/storage.objectAdmin on gs://${BUCKET_NAME}."

gcloud iam service-accounts add-iam-policy-binding "$SA_EMAIL" \
  --member="serviceAccount:${SA_EMAIL}" \
  --role="roles/iam.serviceAccountTokenCreator" \
  --project="$PROJECT_ID"
echo "✓ Granted roles/iam.serviceAccountTokenCreator on ${SA_EMAIL} to itself."

# 4. Grant Pub/Sub Topic Publisher Access (Topic-Scoped Least-Privilege)
echo "--> [4/6] Configuring Pub/Sub topic-level publisher permissions..."
gcloud pubsub topics add-iam-policy-binding vehicle-registration-events \
  --project="$PROJECT_ID" \
  --member="serviceAccount:${SA_EMAIL}" \
  --role="roles/pubsub.publisher"
echo "✓ Granted publisher on vehicle-registration-events."

gcloud pubsub topics add-iam-policy-binding parking-email-notifications \
  --project="$PROJECT_ID" \
  --member="serviceAccount:${SA_EMAIL}" \
  --role="roles/pubsub.publisher"
echo "✓ Granted publisher on parking-email-notifications."

# 5. Provision Secret Manager Secrets
echo "--> [5/6] Provisioning Secrets in Secret Manager..."

# 5a. epark-database-url
if ! gcloud secrets describe epark-database-url --project="$PROJECT_ID" >/dev/null 2>&1; then
  echo "Creating secret container: epark-database-url..."
  gcloud secrets create epark-database-url \
    --project="$PROJECT_ID" \
    --replication-policy=automatic
fi

# Prompt securely for epark_app DATABASE_URL if not provided in environment
if [ -z "${ROTATED_DATABASE_URL:-}" ]; then
  echo ""
  echo "Enter the epark_app pooled PostgreSQL connection string (input will be hidden):"
  read -s ROTATED_DATABASE_URL
  echo ""
fi

echo -n "$ROTATED_DATABASE_URL" | \
gcloud secrets versions add epark-database-url \
  --project="$PROJECT_ID" \
  --data-file=-
echo "✓ Added secret version for epark-database-url."

# 5b. epark-pii-hash-salt
if ! gcloud secrets describe epark-pii-hash-salt --project="$PROJECT_ID" >/dev/null 2>&1; then
  echo "Creating secret container: epark-pii-hash-salt..."
  gcloud secrets create epark-pii-hash-salt \
    --project="$PROJECT_ID" \
    --replication-policy=automatic
fi

echo -n "$PII_SALT" | \
gcloud secrets versions add epark-pii-hash-salt \
  --project="$PROJECT_ID" \
  --data-file=-
echo "✓ Added secret version for epark-pii-hash-salt."

# 6. Configure Secret Manager Access for epark-run-app
echo "--> [6/6] Binding secretAccessor strictly to ${SA_EMAIL}..."
gcloud secrets add-iam-policy-binding epark-database-url \
  --project="$PROJECT_ID" \
  --member="serviceAccount:${SA_EMAIL}" \
  --role="roles/secretmanager.secretAccessor"

gcloud secrets add-iam-policy-binding epark-pii-hash-salt \
  --project="$PROJECT_ID" \
  --member="serviceAccount:${SA_EMAIL}" \
  --role="roles/secretmanager.secretAccessor"
echo "✓ Bound secretAccessor on both secrets strictly to ${SA_EMAIL}."

echo "================================================================="
echo "🎉 ALL RESOURCES & IAM POLICIES PROVISIONED SUCCESSFULLY!"
echo "================================================================="
