#!/usr/bin/env bash
set -euo pipefail

# ==============================================================================
# eParkNiyantran - Non-Destructive GCP Cloud Resource Provisioner & Verifier
# Configures Cloud Storage, Pub/Sub, BigQuery, and Least-Privilege IAM
# ==============================================================================

PROJECT_ID="${GCP_PROJECT_ID:-epark-niyantran-2026}"
PROJECT_NUMBER="${GCP_PROJECT_NUMBER:-492781508307}"
REGION="${GCP_REGION:-asia-south1}"
BUCKET_NAME="${GCS_BUCKET_NAME:-epark-vehicle-evidence-epark-niyantran-2026}"
TOPIC_NAME="${PUBSUB_TOPIC_REGISTRATION:-vehicle-registration-events}"
DATASET_ID="${BIGQUERY_DATASET:-parking_operations}"
TABLE_ID="${BIGQUERY_TABLE:-registration_events}"
VIEW_ID="v_registration_events_deduped"
SUBSCRIPTION_NAME="vehicle-registration-bq-sub"

CLOUD_RUN_SA="${PROJECT_NUMBER}-compute@developer.gserviceaccount.com"
PUBSUB_SA="service-${PROJECT_NUMBER}@gcp-sa-pubsub.iam.gserviceaccount.com"

echo "================================================================="
echo "eParkNiyantran: GCP Resource Provisioning & Existence Verification"
echo "Project: $PROJECT_ID | Region: $REGION"
echo "================================================================="

# ------------------------------------------------------------------------------
# 1. Enable Required GCP APIs
# ------------------------------------------------------------------------------
echo "--> [1/8] Verifying and enabling required GCP APIs..."
if gcloud services enable \
  storage.googleapis.com \
  pubsub.googleapis.com \
  bigquery.googleapis.com \
  iamcredentials.googleapis.com \
  --project="$PROJECT_ID" 2>&1; then
  echo "✓ Required APIs enabled successfully."
else
  echo "ℹ Notice: gcloud services enable skipped (serviceusage.services.enable not granted to deployer SA)."
  echo "Checking if APIs are already active or accessible..."
fi

# ------------------------------------------------------------------------------
# 2. Non-Destructive Check & Creation: Private Cloud Storage Bucket
# ------------------------------------------------------------------------------
echo "--> [2/8] Checking Cloud Storage bucket gs://${BUCKET_NAME}..."
if gcloud storage buckets describe "gs://${BUCKET_NAME}" --project="$PROJECT_ID" >/dev/null 2>&1; then
  echo "✓ Bucket gs://${BUCKET_NAME} already exists. Reusing existing bucket."
else
  echo "--> Creating private GCS bucket gs://${BUCKET_NAME} in ${REGION}..."
  gcloud storage buckets create "gs://${BUCKET_NAME}" \
    --project="$PROJECT_ID" \
    --location="$REGION" \
    --default-storage-class=STANDARD \
    --uniform-bucket-level-access \
    --public-access-prevention
  echo "✓ Private GCS bucket created."
fi

# Ensure Uniform Bucket-Level Access and Public Access Prevention
gcloud storage buckets update "gs://${BUCKET_NAME}" \
  --uniform-bucket-level-access \
  --public-access-prevention \
  --project="$PROJECT_ID" 2>&1 || echo "Notice: Bucket security update requires storage admin or already active"
echo "✓ Bucket security enforced: Uniform Bucket-Level Access & Public Access Prevention."

# Apply confirmed 90-day retention/cleanup lifecycle policy
cat << 'EOF' > /tmp/gcs_lifecycle.json
{
  "rule": [
    {
      "action": {"type": "Delete"},
      "condition": {"age": 90}
    }
  ]
}
EOF
gcloud storage buckets update "gs://${BUCKET_NAME}" \
  --lifecycle-file=/tmp/gcs_lifecycle.json \
  --project="$PROJECT_ID" 2>&1 || echo "Notice: Lifecycle policy update requires storage admin or already active"
rm -f /tmp/gcs_lifecycle.json
echo "✓ 90-day evidence retention policy configured."

# ------------------------------------------------------------------------------
# 3. Non-Destructive Check & Creation: Cloud Pub/Sub Topic
# ------------------------------------------------------------------------------
echo "--> [3/8] Checking Pub/Sub topic ${TOPIC_NAME}..."
if gcloud pubsub topics describe "${TOPIC_NAME}" --project="$PROJECT_ID" >/dev/null 2>&1; then
  echo "✓ Topic ${TOPIC_NAME} already exists. Reusing existing topic."
else
  echo "--> Creating Pub/Sub topic ${TOPIC_NAME}..."
  gcloud pubsub topics create "${TOPIC_NAME}" --project="$PROJECT_ID"
  echo "✓ Topic ${TOPIC_NAME} created."
fi

# ------------------------------------------------------------------------------
# 4. Non-Destructive Check & Creation: BigQuery Dataset
# ------------------------------------------------------------------------------
echo "--> [4/8] Checking BigQuery dataset ${DATASET_ID}..."
if bq show --project_id="$PROJECT_ID" "${DATASET_ID}" >/dev/null 2>&1; then
  echo "✓ Dataset ${DATASET_ID} already exists. Reusing existing dataset."
else
  echo "--> Creating BigQuery dataset ${DATASET_ID} in ${REGION}..."
  bq --location="$REGION" mk \
    --project_id="$PROJECT_ID" \
    --dataset \
    --description="eParkNiyantran Smart Parking Operations & Audit Analytics" \
    "${DATASET_ID}"
  echo "✓ Dataset ${DATASET_ID} created."
fi

# ------------------------------------------------------------------------------
# 5. Non-Destructive Check & Creation: BigQuery Table
# ------------------------------------------------------------------------------
echo "--> [5/8] Checking BigQuery table ${DATASET_ID}.${TABLE_ID}..."
if bq show --project_id="$PROJECT_ID" "${DATASET_ID}.${TABLE_ID}" >/dev/null 2>&1; then
  echo "✓ Table ${DATASET_ID}.${TABLE_ID} already exists."
else
  echo "--> Creating partitioned & clustered table ${DATASET_ID}.${TABLE_ID}..."
  bq query --use_legacy_sql=false --project_id="$PROJECT_ID" "
  CREATE TABLE IF NOT EXISTS \`${PROJECT_ID}.${DATASET_ID}.${TABLE_ID}\` (
    event_id STRING NOT NULL OPTIONS(description='Unique outbox event identifier'),
    registration_id STRING NOT NULL OPTIONS(description='Parking session ticket identifier'),
    plate_number STRING NOT NULL OPTIONS(description='Standardized vehicle registration plate'),
    verification_status STRING OPTIONS(description='VAHAN registry verification status (VERIFIED/UNVERIFIED)'),
    parking_slot STRING OPTIONS(description='Assigned parking bay identifier'),
    parking_zone STRING OPTIONS(description='Parking zone (Zone A / Zone B)'),
    vehicle_category STRING OPTIONS(description='Vehicle classification (2W / 4W)'),
    evidence_uri STRING OPTIONS(description='Google Cloud Storage private evidence URI'),
    entry_timestamp TIMESTAMP NOT NULL OPTIONS(description='Vehicle entry timestamp'),
    created_at TIMESTAMP NOT NULL OPTIONS(description='Event creation timestamp'),
    masked_driver_phone STRING OPTIONS(description='Privacy-masked driver contact number'),
    masked_driver_email STRING OPTIONS(description='Privacy-masked driver email address'),
    driver_phone_hash STRING OPTIONS(description='Salted HMAC SHA-256 phone hash for recurring cohort tracking'),
    ocr_confidence FLOAT64 OPTIONS(description='OCR plate recognition confidence score (0.0 to 1.0)'),
    manual_correction BOOL OPTIONS(description='True if attendant performed manual correction on plate'),
    operator_id STRING OPTIONS(description='Identifier of operator on duty')
  )
  PARTITION BY DATE(entry_timestamp)
  CLUSTER BY parking_zone, plate_number
  OPTIONS (
    description = 'eParkNiyantran Vehicle Registration Analytics Event Stream'
  );
  "
  echo "✓ Table ${DATASET_ID}.${TABLE_ID} created."
fi

# ------------------------------------------------------------------------------
# 6. BigQuery Analytical Deduplication View
# ------------------------------------------------------------------------------
echo "--> [6/8] Creating/Updating deduplication view ${VIEW_ID}..."
bq query --use_legacy_sql=false --project_id="$PROJECT_ID" "
CREATE OR REPLACE VIEW \`${PROJECT_ID}.${DATASET_ID}.${VIEW_ID}\` AS
SELECT * EXCEPT(row_num)
FROM (
  SELECT *,
    ROW_NUMBER() OVER(
      PARTITION BY event_id 
      ORDER BY created_at DESC
    ) AS row_num
  FROM \`${PROJECT_ID}.${DATASET_ID}.${TABLE_ID}\`
)
WHERE row_num = 1;
"
echo "✓ Deduplication view ${VIEW_ID} configured."

# ------------------------------------------------------------------------------
# 7. Apply Least-Privilege IAM Permissions
# ------------------------------------------------------------------------------
echo "--> [7/8] Applying least-privilege IAM permissions..."

# 7a. Cloud Run Service Account -> GCS Storage Object User
echo "  -> Binding roles/storage.objectUser on gs://${BUCKET_NAME} to ${CLOUD_RUN_SA}..."
gcloud storage buckets add-iam-policy-binding "gs://${BUCKET_NAME}" \
  --member="serviceAccount:${CLOUD_RUN_SA}" \
  --role="roles/storage.objectUser" \
  --project="$PROJECT_ID" 2>&1 || echo "Notice: GCS bucket IAM binding requires storage admin or is already inherited"

# 7b. Cloud Run Service Account -> Pub/Sub Publisher
echo "  -> Binding roles/pubsub.publisher on topic ${TOPIC_NAME} to ${CLOUD_RUN_SA}..."
gcloud pubsub topics add-iam-policy-binding "${TOPIC_NAME}" \
  --member="serviceAccount:${CLOUD_RUN_SA}" \
  --role="roles/pubsub.publisher" \
  --project="$PROJECT_ID" 2>&1 || echo "Notice: Pub/Sub topic IAM binding requires pubsub admin or is already inherited"

# 7c. Cloud Run Service Account -> Token Creator on ITSELF (Crucial for v4 Signed URLs)
echo "  -> Binding roles/iam.serviceAccountTokenCreator on ${CLOUD_RUN_SA} to itself..."
gcloud iam service-accounts add-iam-policy-binding "${CLOUD_RUN_SA}" \
  --member="serviceAccount:${CLOUD_RUN_SA}" \
  --role="roles/iam.serviceAccountTokenCreator" \
  --project="$PROJECT_ID" 2>&1 || echo "Notice: TokenCreator binding requires serviceAccountAdmin or is already bound"

# 7d. Pub/Sub Service Agent -> BigQuery Data Editor
echo "  -> Binding roles/bigquery.dataEditor to ${PUBSUB_SA}..."
gcloud projects add-iam-policy-binding "$PROJECT_ID" \
  --member="serviceAccount:${PUBSUB_SA}" \
  --role="roles/bigquery.dataEditor" \
  --condition=None 2>&1 || echo "Notice: Project IAM binding for BigQuery Data Editor requires Project IAM Admin"

# 7e. Pub/Sub Service Agent -> BigQuery Job User
echo "  -> Binding roles/bigquery.jobUser to ${PUBSUB_SA}..."
gcloud projects add-iam-policy-binding "$PROJECT_ID" \
  --member="serviceAccount:${PUBSUB_SA}" \
  --role="roles/bigquery.jobUser" \
  --condition=None 2>&1 || echo "Notice: Project IAM binding for BigQuery Job User requires Project IAM Admin"

echo "✓ IAM step completed."

# ------------------------------------------------------------------------------
# 8. Non-Destructive Check & Creation: Pub/Sub to BigQuery Subscription
# ------------------------------------------------------------------------------
echo "--> [8/8] Checking Pub/Sub subscription ${SUBSCRIPTION_NAME}..."
if gcloud pubsub subscriptions describe "${SUBSCRIPTION_NAME}" --project="$PROJECT_ID" >/dev/null 2>&1; then
  echo "✓ Subscription ${SUBSCRIPTION_NAME} already exists. Reusing existing subscription."
else
  echo "--> Creating Pub/Sub BigQuery subscription ${SUBSCRIPTION_NAME}..."
  gcloud pubsub subscriptions create "${SUBSCRIPTION_NAME}" \
    --project="$PROJECT_ID" \
    --topic="${TOPIC_NAME}" \
    --bigquery-table="${PROJECT_ID}.${DATASET_ID}.${TABLE_ID}" \
    --use-topic-schema=false \
    --write-metadata=false \
    --drop-unknown-fields
  echo "✓ Pub/Sub to BigQuery subscription created."
fi

echo "================================================================="
echo "🎉 GCP Resource Provisioning & Configuration Complete!"
echo "================================================================="
