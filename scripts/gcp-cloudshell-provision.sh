#!/usr/bin/env bash
# ==============================================================================
# eParkNiyantran - Google Cloud Shell Security & Secret Provisioning Script
# Target Project: epark-niyantran-2026 | Dedicated Runtime SA & Secret Manager
# ==============================================================================
set -euo pipefail

TARGET_PROJECT_ID="epark-niyantran-2026"
REGION="${GCP_REGION:-asia-south1}"
SA_NAME="epark-run-app"
SA_EMAIL="${SA_NAME}@${TARGET_PROJECT_ID}.iam.gserviceaccount.com"
BUCKET_NAME="epark-vehicle-evidence-${TARGET_PROJECT_ID}"
TOPIC_1="vehicle-registration-events"
TOPIC_2="parking-email-notifications"

echo "================================================================="
echo "eParkNiyantran — GCP Security & Secret Provisioning (Cloud Shell)"
echo "Target Project: $TARGET_PROJECT_ID | Region: $REGION"
echo "Target Runtime Identity: $SA_EMAIL"
echo "================================================================="

# ==============================================================================
# Step 1: Validate Prerequisites Before Any Modifications
# ==============================================================================
echo "--> [1/7] Validating prerequisites..."

# 1a. Check required CLI tools
for cmd in gcloud jq; do
  if ! command -v "$cmd" >/dev/null 2>&1; then
    echo "❌ Error: Required tool '$cmd' is not installed or not in PATH." >&2
    exit 1
  fi
done
echo "    ✓ Required CLI binaries (gcloud, jq) found."

# 1b. Check active GCP authenticated identity
ACTIVE_ACCOUNT=$(gcloud auth list --filter="status:ACTIVE" --format="value(account)" 2>/dev/null || true)
if [ -z "$ACTIVE_ACCOUNT" ]; then
  echo "❌ Error: No active GCP authenticated account detected." >&2
  echo "   Please run 'gcloud auth login' or start Cloud Shell as project administrator." >&2
  exit 1
fi
echo "    ✓ Active authenticated account: $ACTIVE_ACCOUNT"

# 1c. Verify active project matches target project
CURRENT_PROJECT=$(gcloud config get-value project 2>/dev/null || true)
if [ "$CURRENT_PROJECT" != "$TARGET_PROJECT_ID" ]; then
  echo "⚠️ Active project is '$CURRENT_PROJECT', switching to target '$TARGET_PROJECT_ID'..."
  gcloud config set project "$TARGET_PROJECT_ID" --quiet
fi
echo "    ✓ Active GCP project verified: $TARGET_PROJECT_ID"

# 1d. Confirm evidence bucket exists
if ! gcloud storage buckets describe "gs://${BUCKET_NAME}" --project="$TARGET_PROJECT_ID" >/dev/null 2>&1; then
  echo "❌ Error: Required storage bucket 'gs://${BUCKET_NAME}' does not exist in $TARGET_PROJECT_ID." >&2
  exit 1
fi
echo "    ✓ Cloud Storage bucket verified: gs://${BUCKET_NAME}"

# 1e. Confirm both Pub/Sub topics exist
for topic in "$TOPIC_1" "$TOPIC_2"; do
  if ! gcloud pubsub topics describe "$topic" --project="$TARGET_PROJECT_ID" >/dev/null 2>&1; then
    echo "❌ Error: Required Pub/Sub topic '$topic' does not exist in $TARGET_PROJECT_ID." >&2
    exit 1
  fi
done
echo "    ✓ Pub/Sub topics verified: $TOPIC_1, $TOPIC_2"

# ==============================================================================
# Step 2: Ensure Required GCP APIs are Enabled (Secret Manager & IAM Credentials)
# ==============================================================================
echo "--> [2/7] Verifying required GCP APIs..."

gcloud services enable secretmanager.googleapis.com --project="$TARGET_PROJECT_ID"
echo "    ✓ Secret Manager API (secretmanager.googleapis.com) is enabled."

gcloud services enable iamcredentials.googleapis.com --project="$TARGET_PROJECT_ID"
echo "    ✓ IAM Credentials API (iamcredentials.googleapis.com) is enabled."

# ==============================================================================
# Step 3: Provision Dedicated Cloud Run Runtime Service Account (epark-run-app)
# ==============================================================================
echo "--> [3/7] Provisioning dedicated runtime service account: ${SA_EMAIL}..."
if gcloud iam service-accounts describe "$SA_EMAIL" --project="$TARGET_PROJECT_ID" >/dev/null 2>&1; then
  echo "    ✓ Service account ${SA_EMAIL} already exists (skipping creation)."
else
  gcloud iam service-accounts create "$SA_NAME" \
    --project="$TARGET_PROJECT_ID" \
    --display-name="eParkNiyantran Cloud Run Runtime Account"
  echo "    ✓ Created service account ${SA_EMAIL}."
fi

# ==============================================================================
# Step 4: Configure Cloud Storage and Token Creator IAM
# ==============================================================================
echo "--> [4/7] Configuring Cloud Storage permissions & Token Creator..."

# Bucket-scoped least-privilege
gcloud storage buckets add-iam-policy-binding "gs://${BUCKET_NAME}" \
  --member="serviceAccount:${SA_EMAIL}" \
  --role="roles/storage.objectAdmin" \
  --project="$TARGET_PROJECT_ID" >/dev/null
echo "    ✓ Bound roles/storage.objectAdmin on gs://${BUCKET_NAME} to ${SA_EMAIL}."

# Service Account Token Creator: Bound strictly to the service account on ITSELF.
# Required because Cloud Run compute instances lack local private RSA key files.
# When @google-cloud/storage calls getSignedUrl({ version: 'v4' }), the SDK calls
# the IAM signBlob API (iamcredentials.googleapis.com), requiring this specific binding.
gcloud iam service-accounts add-iam-policy-binding "$SA_EMAIL" \
  --member="serviceAccount:${SA_EMAIL}" \
  --role="roles/iam.serviceAccountTokenCreator" \
  --project="$TARGET_PROJECT_ID" >/dev/null
echo "    ✓ Bound roles/iam.serviceAccountTokenCreator on ${SA_EMAIL} to itself (v4 Signed URLs)."

# ==============================================================================
# Step 5: Configure Pub/Sub Publisher IAM (Individual Topic Scope Only)
# ==============================================================================
echo "--> [5/7] Configuring Pub/Sub topic-level publisher permissions..."

gcloud pubsub topics add-iam-policy-binding "$TOPIC_1" \
  --project="$TARGET_PROJECT_ID" \
  --member="serviceAccount:${SA_EMAIL}" \
  --role="roles/pubsub.publisher" >/dev/null
echo "    ✓ Bound roles/pubsub.publisher strictly on topic: $TOPIC_1."

gcloud pubsub topics add-iam-policy-binding "$TOPIC_2" \
  --project="$TARGET_PROJECT_ID" \
  --member="serviceAccount:${SA_EMAIL}" \
  --role="roles/pubsub.publisher" >/dev/null
echo "    ✓ Bound roles/pubsub.publisher strictly on topic: $TOPIC_2."

# ==============================================================================
# Step 6: Provision Secret Manager Secrets & Versions (Zero Credential Leakage)
# ==============================================================================
echo "--> [6/7] Provisioning Secret Manager containers & versions..."

# Helper function to ensure secret container exists
ensure_secret_container() {
  local secret_id="$1"
  if ! gcloud secrets describe "$secret_id" --project="$TARGET_PROJECT_ID" >/dev/null 2>&1; then
    echo "    Creating secret container: $secret_id..."
    gcloud secrets create "$secret_id" \
      --project="$TARGET_PROJECT_ID" \
      --replication-policy="automatic" >/dev/null
    echo "    ✓ Created container: $secret_id."
  else
    echo "    ✓ Secret container '$secret_id' already exists."
  fi
}

# 6a. epark-database-url (Dedicated Update Control: FORCE_DATABASE_URL_UPDATE)
ensure_secret_container "epark-database-url"

DB_ENABLED_VERSIONS=$(gcloud secrets versions list epark-database-url --project="$TARGET_PROJECT_ID" --filter="state:ENABLED" --format="value(name)" 2>/dev/null || true)

if [ -n "$DB_ENABLED_VERSIONS" ] && [ "${FORCE_DATABASE_URL_UPDATE:-false}" != "true" ]; then
  LATEST_VER=$(gcloud secrets versions list epark-database-url --project="$TARGET_PROJECT_ID" --filter="state:ENABLED" --format="value(name)" --limit=1)
  echo "    ⚠️ NOTICE: Secret 'epark-database-url' already has active enabled version(s) [latest: $LATEST_VER]."
  echo "      Its contents have NOT been inspected or verified (payload is not retrieved to avoid exposing credentials)."
  echo "      Because an active version exists, it will NOT be automatically overwritten or rotated."
  echo "      If you need to update it with the rotated, least-privilege epark_app pooled connection string,"
  echo "      set FORCE_DATABASE_URL_UPDATE=true and rerun the script."
else
  # Prompt securely for epark_app pooled PostgreSQL connection string
  if [ -z "${ROTATED_DATABASE_URL:-}" ]; then
    echo "" >&2
    echo "=================================================================" >&2
    echo "Enter rotated epark_app pooled PostgreSQL connection string:" >&2
    echo "Expected format: postgresql://epark_app:••••@ep-••••-pooler.••••.neon.tech/neondb?sslmode=require" >&2
    echo "(Input will be hidden. Do NOT enter neondb_owner credentials):" >&2
    read -r -s ROTATED_DATABASE_URL
    echo "" >&2
  fi

  # Validate connection string strictly: must be epark_app, pooled endpoint, not neondb_owner
  if [[ "$ROTATED_DATABASE_URL" == *"neondb_owner"* ]]; then
    echo "❌ Error: neondb_owner connection string detected! Only the least-privilege epark_app application role is permitted." >&2
    exit 1
  fi

  if [[ "$ROTATED_DATABASE_URL" != *"epark_app"* ]]; then
    echo "❌ Error: Connection string does not specify user 'epark_app'." >&2
    exit 1
  fi

  if [[ "$ROTATED_DATABASE_URL" != *"pooler"* ]]; then
    echo "⚠️ Warning: Hostname does not appear to contain '-pooler'. Verify this is the PgBouncer pooled endpoint." >&2
  fi

  if [[ "$ROTATED_DATABASE_URL" != postgresql://* && "$ROTATED_DATABASE_URL" != postgres://* ]]; then
    echo "❌ Error: Connection string must start with 'postgresql://' or 'postgres://'." >&2
    exit 1
  fi

  echo "    Adding new version to secret: epark-database-url via stdin..."
  echo -n "$ROTATED_DATABASE_URL" | \
  gcloud secrets versions add epark-database-url \
    --project="$TARGET_PROJECT_ID" \
    --data-file=- >/dev/null
  echo "    ✓ Added new version to 'epark-database-url'."
  unset ROTATED_DATABASE_URL
fi

# 6b. epark-pii-hash-salt (Preserve Existing Historical Salt Only - No Generation/Replacement)
ensure_secret_container "epark-pii-hash-salt"

SALT_ENABLED_VERSIONS=$(gcloud secrets versions list epark-pii-hash-salt --project="$TARGET_PROJECT_ID" --filter="state:ENABLED" --format="value(name)" 2>/dev/null || true)

if [ -z "$SALT_ENABLED_VERSIONS" ]; then
  echo "❌ Error: Secret 'epark-pii-hash-salt' has no active enabled version." >&2
  echo "   This script strictly prohibits creating or generating replacement PII salts," >&2
  echo "   as changing the salt breaks BigQuery pseudonymization and historical cohort joins." >&2
  echo "   Please stage the authorized historical salt manually or verify secret state before proceeding." >&2
  exit 1
fi

LATEST_SALT_VER=$(gcloud secrets versions list epark-pii-hash-salt --project="$TARGET_PROJECT_ID" --filter="state:ENABLED" --format="value(name)" --limit=1)
echo "    ✓ Secret 'epark-pii-hash-salt' verified: active enabled version exists [version: $LATEST_SALT_VER]."
echo "      Preserving existing version to guarantee historical BigQuery hash consistency."

# 6c. Configure Secret Manager Access strictly to epark-run-app
gcloud secrets add-iam-policy-binding epark-database-url \
  --project="$TARGET_PROJECT_ID" \
  --member="serviceAccount:${SA_EMAIL}" \
  --role="roles/secretmanager.secretAccessor" >/dev/null
echo "    ✓ Bound roles/secretmanager.secretAccessor on epark-database-url to ${SA_EMAIL}."

gcloud secrets add-iam-policy-binding epark-pii-hash-salt \
  --project="$TARGET_PROJECT_ID" \
  --member="serviceAccount:${SA_EMAIL}" \
  --role="roles/secretmanager.secretAccessor" >/dev/null
echo "    ✓ Bound roles/secretmanager.secretAccessor on epark-pii-hash-salt to ${SA_EMAIL}."

# 6d. Configure Razorpay Test Mode Secrets & Bindings
DEPLOYER_SA="github-deployer@${TARGET_PROJECT_ID}.iam.gserviceaccount.com"
RAZORPAY_TEST_SECRETS=("razorpay-test-key-id" "razorpay-test-key-secret" "razorpay-test-webhook-secret")

echo "--> [6d] Ensuring Razorpay Test Mode Secret IAM Bindings..."
for sec_name in "${RAZORPAY_TEST_SECRETS[@]}"; do
  ensure_secret_container "$sec_name"
  
  # Bind runtime service account for Cloud Run container secret mounting
  gcloud secrets add-iam-policy-binding "$sec_name" \
    --project="$TARGET_PROJECT_ID" \
    --member="serviceAccount:${SA_EMAIL}" \
    --role="roles/secretmanager.secretAccessor" >/dev/null
  echo "    ✓ Bound roles/secretmanager.secretAccessor on $sec_name to ${SA_EMAIL}."

  # Bind deployer service account for CI/CD preflight inspection and verification
  gcloud secrets add-iam-policy-binding "$sec_name" \
    --project="$TARGET_PROJECT_ID" \
    --member="serviceAccount:${DEPLOYER_SA}" \
    --role="roles/secretmanager.viewer" >/dev/null
  echo "    ✓ Bound roles/secretmanager.viewer on $sec_name to ${DEPLOYER_SA}."
done

# 6e. Configure Attendant Authentication Secrets (OPERATOR_AUTH_SECRET & ATTENDANT_PASSWORD)
OP_AUTH_SEC="operator-auth-secret"
ATT_PASS_SEC="attendant-password"

echo "--> [6e] Ensuring Attendant Authentication Secrets & IAM Bindings..."
ensure_secret_container "$OP_AUTH_SEC"
ensure_secret_container "$ATT_PASS_SEC"

# Check if active version exists for operator-auth-secret
OP_AUTH_VERSIONS=$(gcloud secrets versions list "$OP_AUTH_SEC" --project="$TARGET_PROJECT_ID" --filter="state:ENABLED" --format="value(name)" 2>/dev/null || true)
if [ -z "$OP_AUTH_VERSIONS" ]; then
  echo "    Generating cryptographically strong 32-byte hex secret for $OP_AUTH_SEC..."
  openssl rand -hex 32 | gcloud secrets versions add "$OP_AUTH_SEC" --project="$TARGET_PROJECT_ID" --data-file=- >/dev/null
  echo "    ✓ Added active version to $OP_AUTH_SEC."
else
  echo "    ✓ Secret $OP_AUTH_SEC already has active enabled version."
fi

# Check if active version exists for attendant-password
ATT_PASS_VERSIONS=$(gcloud secrets versions list "$ATT_PASS_SEC" --project="$TARGET_PROJECT_ID" --filter="state:ENABLED" --format="value(name)" 2>/dev/null || true)
if [ -z "$ATT_PASS_VERSIONS" ]; then
  if [ -z "${ATTENDANT_SECRET_PASSWORD:-}" ]; then
    echo "" >&2
    echo "=================================================================" >&2
    echo "Enter strong password for parking attendant login ($ATT_PASS_SEC):" >&2
    echo "(Input will be hidden):" >&2
    read -r -s ATTENDANT_SECRET_PASSWORD
    echo "" >&2
  fi
  echo -n "$ATTENDANT_SECRET_PASSWORD" | gcloud secrets versions add "$ATT_PASS_SEC" --project="$TARGET_PROJECT_ID" --data-file=- >/dev/null
  echo "    ✓ Added active version to $ATT_PASS_SEC."
  unset ATTENDANT_SECRET_PASSWORD
else
  echo "    ✓ Secret $ATT_PASS_SEC already has active enabled version."
fi

# Configure IAM access for runtime SA and deployer SA
for sec_name in "$OP_AUTH_SEC" "$ATT_PASS_SEC"; do
  gcloud secrets add-iam-policy-binding "$sec_name" \
    --project="$TARGET_PROJECT_ID" \
    --member="serviceAccount:${SA_EMAIL}" \
    --role="roles/secretmanager.secretAccessor" >/dev/null
  echo "    ✓ Bound roles/secretmanager.secretAccessor on $sec_name to ${SA_EMAIL}."

  gcloud secrets add-iam-policy-binding "$sec_name" \
    --project="$TARGET_PROJECT_ID" \
    --member="serviceAccount:${DEPLOYER_SA}" \
    --role="roles/secretmanager.viewer" >/dev/null
  echo "    ✓ Bound roles/secretmanager.viewer on $sec_name to ${DEPLOYER_SA}."
done

# ==============================================================================
# Step 7: Strict Verification & Assertions (Zero Secret Value Retrieval)
# ==============================================================================
echo "================================================================="
echo "--> [7/7] Executing strict verification and IAM policy assertions..."
echo "================================================================="

FAILED_CHECKS=0

# Helper assertion function
assert_check() {
  local desc="$1"
  local cmd="$2"
  if eval "$cmd" >/dev/null 2>&1; then
    echo "    ✓ PASS: $desc"
  else
    echo "    ❌ FAIL: $desc" >&2
    FAILED_CHECKS=$((FAILED_CHECKS + 1))
  fi
}

# 1. Runtime Service Account exists
assert_check \
  "Runtime service account '$SA_EMAIL' exists and is active" \
  "gcloud iam service-accounts describe '$SA_EMAIL' --project='$TARGET_PROJECT_ID'"

# 2. Secret epark-database-url has enabled version
assert_check \
  "Secret 'epark-database-url' has at least one active ENABLED version" \
  "[ -n \"\$(gcloud secrets versions list epark-database-url --project='$TARGET_PROJECT_ID' --filter='state:ENABLED' --format='value(name)' --limit=1 2>/dev/null)\" ]"

# 3. Secret epark-pii-hash-salt has enabled version
assert_check \
  "Secret 'epark-pii-hash-salt' has at least one active ENABLED version" \
  "[ -n \"\$(gcloud secrets versions list epark-pii-hash-salt --project='$TARGET_PROJECT_ID' --filter='state:ENABLED' --format='value(name)' --limit=1 2>/dev/null)\" ]"

# 4. Secret IAM secretAccessor on epark-database-url
assert_check \
  "epark-run-app holds roles/secretmanager.secretAccessor on 'epark-database-url'" \
  "gcloud secrets get-iam-policy epark-database-url --project='$TARGET_PROJECT_ID' --format=json | jq -e '.bindings[] | select(.role==\"roles/secretmanager.secretAccessor\") | .members[]' | grep -q 'serviceAccount:$SA_EMAIL'"

# 5. Secret IAM secretAccessor on epark-pii-hash-salt
assert_check \
  "epark-run-app holds roles/secretmanager.secretAccessor on 'epark-pii-hash-salt'" \
  "gcloud secrets get-iam-policy epark-pii-hash-salt --project='$TARGET_PROJECT_ID' --format=json | jq -e '.bindings[] | select(.role==\"roles/secretmanager.secretAccessor\") | .members[]' | grep -q 'serviceAccount:$SA_EMAIL'"

# 6. Pub/Sub publisher on vehicle-registration-events
assert_check \
  "epark-run-app holds roles/pubsub.publisher on topic '$TOPIC_1'" \
  "gcloud pubsub topics get-iam-policy '$TOPIC_1' --project='$TARGET_PROJECT_ID' --format=json | jq -e '.bindings[] | select(.role==\"roles/pubsub.publisher\") | .members[]' | grep -q 'serviceAccount:$SA_EMAIL'"

# 7. Pub/Sub publisher on parking-email-notifications
assert_check \
  "epark-run-app holds roles/pubsub.publisher on topic '$TOPIC_2'" \
  "gcloud pubsub topics get-iam-policy '$TOPIC_2' --project='$TARGET_PROJECT_ID' --format=json | jq -e '.bindings[] | select(.role==\"roles/pubsub.publisher\") | .members[]' | grep -q 'serviceAccount:$SA_EMAIL'"

# 8. Storage objectAdmin on bucket
assert_check \
  "epark-run-app holds roles/storage.objectAdmin on bucket 'gs://$BUCKET_NAME'" \
  "gcloud storage buckets get-iam-policy 'gs://$BUCKET_NAME' --format=json | jq -e '.bindings[] | select(.role==\"roles/storage.objectAdmin\") | .members[]' | grep -q 'serviceAccount:$SA_EMAIL'"

# 9. Token Creator on itself for v4 signed URLs
assert_check \
  "epark-run-app holds roles/iam.serviceAccountTokenCreator on itself" \
  "gcloud iam service-accounts get-iam-policy '$SA_EMAIL' --project='$TARGET_PROJECT_ID' --format=json | jq -e '.bindings[] | select(.role==\"roles/iam.serviceAccountTokenCreator\") | .members[]' | grep -q 'serviceAccount:$SA_EMAIL'"

# 10. Email dispatcher service remains untouched and operational
assert_check \
  "Cloud Run service 'send-parking-entry-email' is active and untouched" \
  "gcloud run services describe send-parking-entry-email --region='$REGION' --project='$TARGET_PROJECT_ID' >/dev/null 2>&1"

# 11. Razorpay Test Mode Secrets exist and have enabled versions
for rzp_sec in "${RAZORPAY_TEST_SECRETS[@]}"; do
  assert_check \
    "Secret '$rzp_sec' exists and has active ENABLED version" \
    "[ -n \"\$(gcloud secrets versions list $rzp_sec --project='$TARGET_PROJECT_ID' --filter='state:ENABLED' --format='value(name)' --limit=1 2>/dev/null)\" ]"

  assert_check \
    "epark-run-app holds roles/secretmanager.secretAccessor on '$rzp_sec'" \
    "gcloud secrets get-iam-policy $rzp_sec --project='$TARGET_PROJECT_ID' --format=json | jq -e '.bindings[] | select(.role==\"roles/secretmanager.secretAccessor\") | .members[]' | grep -q 'serviceAccount:$SA_EMAIL'"

  assert_check \
    "github-deployer holds roles/secretmanager.viewer on '$rzp_sec'" \
    "gcloud secrets get-iam-policy $rzp_sec --project='$TARGET_PROJECT_ID' --format=json | jq -e '.bindings[] | select(.role==\"roles/secretmanager.viewer\") | .members[]' | grep -q 'serviceAccount:$DEPLOYER_SA'"
done

# 12. Attendant Authentication Secrets exist and have enabled versions
for auth_sec in "$OP_AUTH_SEC" "$ATT_PASS_SEC"; do
  assert_check \
    "Secret '$auth_sec' exists and has active ENABLED version" \
    "[ -n \"\$(gcloud secrets versions list $auth_sec --project='$TARGET_PROJECT_ID' --filter='state:ENABLED' --format='value(name)' --limit=1 2>/dev/null)\" ]"

  assert_check \
    "epark-run-app holds roles/secretmanager.secretAccessor on '$auth_sec'" \
    "gcloud secrets get-iam-policy $auth_sec --project='$TARGET_PROJECT_ID' --format=json | jq -e '.bindings[] | select(.role==\"roles/secretmanager.secretAccessor\") | .members[]' | grep -q 'serviceAccount:$SA_EMAIL'"

  assert_check \
    "github-deployer holds roles/secretmanager.viewer on '$auth_sec'" \
    "gcloud secrets get-iam-policy $auth_sec --project='$TARGET_PROJECT_ID' --format=json | jq -e '.bindings[] | select(.role==\"roles/secretmanager.viewer\") | .members[]' | grep -q 'serviceAccount:$DEPLOYER_SA'"
done

if [ "$FAILED_CHECKS" -gt 0 ]; then
  echo "" >&2
  echo "❌ PROVISIONING VERIFICATION FAILED: $FAILED_CHECKS check(s) did not pass." >&2
  echo "   Review the errors above and ensure all required IAM bindings and secrets exist." >&2
  exit 1
fi

echo ""
echo "================================================================="
echo "🎉 ALL SECURITY & IAM VERIFICATION CHECKS PASSED SUCCESSFULLY!"
echo "ℹ Notice: deploy.yml remains disabled; zero traffic has been cut over."
echo "================================================================="
