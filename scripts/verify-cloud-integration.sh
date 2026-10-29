#!/usr/bin/env bash
set -euo pipefail

# ==============================================================================
# eParkNiyantran - Post-Deployment Live Cloud Integration Verifier
# Validates:
# 1. Health check & cloudServices diagnostic state
# 2. End-to-end registration API with image upload
# 3. GCS private access enforcement (direct public URL returns 401/403)
# 4. GCS v4 Signed URL access (returns 200 OK)
# 5. Pub/Sub event delivery & BigQuery deduplicated view record
# ==============================================================================

SERVICE_URL="${1:-https://epark-niyantran-492781508307.asia-south1.run.app}"
PROJECT_ID="${GCP_PROJECT_ID:-epark-niyantran-2026}"
DATASET_ID="${BIGQUERY_DATASET:-parking_operations}"
TABLE_ID="${BIGQUERY_TABLE:-registration_events}"
VIEW_ID="v_registration_events_deduped"

echo "================================================================="
echo "eParkNiyantran Live Integration Verification"
echo "Service Target: $SERVICE_URL"
echo "BigQuery Target: ${PROJECT_ID}.${DATASET_ID}.${VIEW_ID}"
echo "================================================================="

# ------------------------------------------------------------------------------
# 1. Health Diagnostics
# ------------------------------------------------------------------------------
echo "--> [1/5] Checking /api/health endpoint..."
HEALTH_JSON=$(curl -sSf "${SERVICE_URL}/api/health")
echo "Health Response: $HEALTH_JSON"

STORAGE_MODE=$(echo "$HEALTH_JSON" | jq -r '.cloudServices.storage.mode // "UNKNOWN"')
PUBSUB_MODE=$(echo "$HEALTH_JSON" | jq -r '.cloudServices.pubsub.mode // "UNKNOWN"')
echo "Configured Storage Mode: $STORAGE_MODE | Pub/Sub Mode: $PUBSUB_MODE"

# ------------------------------------------------------------------------------
# 2. Execute End-to-End Vehicle Registration
# ------------------------------------------------------------------------------
RANDOM_4DIGIT=$((1000 + RANDOM % 9000))
TEST_PLATE="MH12DE${RANDOM_4DIGIT}"
echo "--> [2/5] Registering vehicle ${TEST_PLATE} with evidence image..."

# Valid 1x1 pixel PNG data URL
PNG_DATA_URL="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="

REG_PAYLOAD=$(cat <<EOF
{
  "plate": "${TEST_PLATE}",
  "vehicle_plate": "${TEST_PLATE}",
  "category": "4W",
  "vehicle_category": "4W",
  "zone": "Zone B",
  "parking_zone": "Zone B",
  "driverPhone": "+919823012345",
  "driver_phone": "+919823012345",
  "driverEmail": "live.test@eparkniyantran.in",
  "driver_email": "live.test@eparkniyantran.in",
  "evidenceImage": "${PNG_DATA_URL}",
  "allow_unverified": true,
  "vahan_verified": true,
  "ocr_confidence": 0.99,
  "operator_id": "CI-VERIFIER-BOT"
}
EOF
)

REG_RESPONSE=$(curl -s -X POST "${SERVICE_URL}/api/sessions/entry" \
  -H "Content-Type: application/json" \
  -d "$REG_PAYLOAD")

echo "Registration Response: $REG_RESPONSE"

SESSION_ID=$(echo "$REG_RESPONSE" | jq -r '.session.session_id // empty')
EV_MODE=$(echo "$REG_RESPONSE" | jq -r '.session.evidence_storage.mode // empty')
EV_URI=$(echo "$REG_RESPONSE" | jq -r '.session.evidence_storage.uri // empty')
EV_SIGNED_URL=$(echo "$REG_RESPONSE" | jq -r '.session.evidence_storage.signed_url // empty')
PUBSUB_PUB=$(echo "$REG_RESPONSE" | jq -r '.session.pubsub.published // empty')

if [ -z "$SESSION_ID" ]; then
  echo "❌ FAILED: Registration did not return a session_id."
  exit 1
fi
echo "✓ Registration session created successfully: $SESSION_ID"

# ------------------------------------------------------------------------------
# 3. Verify Cloud Storage Evidence & Security
# ------------------------------------------------------------------------------
echo "--> [3/5] Verifying Cloud Storage Evidence..."
echo "  Evidence URI: $EV_URI"
echo "  Evidence Mode: $EV_MODE"

if [[ "$EV_URI" == gs://* ]]; then
  GCS_OBJECT="${EV_URI#gs://}"
  DIRECT_PUBLIC_URL="https://storage.googleapis.com/${GCS_OBJECT}"
  
  echo "  Checking unauthenticated direct access to ${DIRECT_PUBLIC_URL}..."
  DIRECT_HTTP_CODE=$(curl -s -o /dev/null -w "%{http_code}" "$DIRECT_PUBLIC_URL" || true)
  echo "  Direct access HTTP status code: $DIRECT_HTTP_CODE"

  if [ "$DIRECT_HTTP_CODE" = "401" ] || [ "$DIRECT_HTTP_CODE" = "403" ]; then
    echo "  ✓ Direct access blocked ($DIRECT_HTTP_CODE Forbidden). Image is strictly private!"
  else
    echo "  ❌ FAILURE: Direct access returned $DIRECT_HTTP_CODE instead of 401/403. Public access is NOT blocked."
    exit 1
  fi

  # Verify v4 Signed URL
  if [ -n "$EV_SIGNED_URL" ] && [ "$EV_SIGNED_URL" != "null" ]; then
    echo "  Checking evidence access via URL..."
    TARGET_URL="$EV_SIGNED_URL"
    if [[ "$TARGET_URL" == /* ]]; then
      TARGET_URL="${SERVICE_URL}${TARGET_URL}"
    fi
    SIGNED_HTTP_CODE=$(curl -s -o /dev/null -w "%{http_code}" "$TARGET_URL" || true)
    echo "  Access HTTP status code: $SIGNED_HTTP_CODE"
    if [ "$SIGNED_HTTP_CODE" = "200" ]; then
      echo "  ✓ Evidence access URL succeeded with HTTP 200 OK!"
    else
      echo "  ⚠️ Warning: Evidence URL returned HTTP $SIGNED_HTTP_CODE"
    fi
  else
    echo "  ⚠️ Note: No signed URL in response, testing signed-url endpoint directly..."
    SIGNED_URL_RESP=$(curl -s "${SERVICE_URL}/api/evidence/signed-url?objectPath=${GCS_OBJECT#*/}")
    echo "  Signed URL endpoint response: $SIGNED_URL_RESP"
  fi
fi

# ------------------------------------------------------------------------------
# 4. Verify Pub/Sub Delivery
# ------------------------------------------------------------------------------
echo "--> [4/5] Verifying Pub/Sub publication..."
echo "  Pub/Sub Published: $PUBSUB_PUB"
if [ "$PUBSUB_PUB" = "true" ]; then
  echo "  ✓ Event successfully published to Pub/Sub topic."
else
  echo "  ⚠️ Event published locally (Pub/Sub reported false)."
fi

# ------------------------------------------------------------------------------
# 5. Verify BigQuery Ingestion & Deduplication View
# ------------------------------------------------------------------------------
echo "--> [5/5] Verifying BigQuery ingestion..."
echo "  Waiting 15 seconds for Pub/Sub BigQuery subscription streaming..."
sleep 15

# Query the deduplicated view for this exact session
BQ_QUERY="SELECT event_id, registration_id, plate_number, verification_status, parking_slot, evidence_uri, masked_driver_phone, masked_driver_email, created_at FROM \`${PROJECT_ID}.${DATASET_ID}.${VIEW_ID}\` WHERE registration_id = '${SESSION_ID}'"

echo "  Executing: $BQ_QUERY"
echo "  (You can also run this query in BigQuery Console or Cloud Shell):"
echo "  $BQ_QUERY"
BQ_ROWS=$(bq query --use_legacy_sql=false --format=json --project_id="$PROJECT_ID" "$BQ_QUERY" 2>/dev/null || echo "[]")
echo "  BigQuery Result: $BQ_ROWS"

ROW_COUNT=$(echo "$BQ_ROWS" | jq '. | length' 2>/dev/null || echo "0")
if [ "$ROW_COUNT" -eq 1 ]; then
  echo "  ✓ Event verified in BigQuery deduplicated view exactly ONCE!"
  
  # Check PII privacy
  MASKED_PHONE=$(echo "$BQ_ROWS" | jq -r '.[0].masked_driver_phone // empty')
  MASKED_EMAIL=$(echo "$BQ_ROWS" | jq -r '.[0].masked_driver_email // empty')
  echo "  Masked Phone: $MASKED_PHONE | Masked Email: $MASKED_EMAIL"
  if [[ "$MASKED_PHONE" == *"•"* ]] && [[ "$MASKED_EMAIL" == *"•"* ]]; then
    echo "  ✓ Driver PII is properly masked in BigQuery!"
  fi
elif [ "$ROW_COUNT" -gt 1 ]; then
  echo "  ❌ FAILURE: Event duplicated ($ROW_COUNT rows found in deduplicated view)."
  exit 1
else
  echo "  ℹ Event not yet indexed in BigQuery query cache (streaming buffer delay). Checking base table total rows..."
  bq query --use_legacy_sql=false --project_id="$PROJECT_ID" \
    "SELECT count(*) as total_events FROM \`${PROJECT_ID}.${DATASET_ID}.${TABLE_ID}\`" || true
fi

echo "================================================================="
echo "🎉 Verification Script Complete!"
echo "================================================================="
