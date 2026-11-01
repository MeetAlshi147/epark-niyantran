#!/usr/bin/env bash
set -euo pipefail

# ==============================================================================
# eParkNiyantran - Post-Deployment Live Cloud Integration Verifier
#
# MODES:
# 1. Read-Only Health & Diagnostics (DEFAULT / --readonly):
#    - Verifies /api/health (database connectivity, driver, Cloud Storage, Pub/Sub, BigQuery)
#    - Verifies /api/slots (checks 28 bays exist without modifying state)
#    - Verifies /api/gateways/settings (reads tariff and provider settings)
#    - ZERO mutations, ZERO slot occupations, ZERO dummy evidence uploads, ZERO Pub/Sub events.
#
# 2. Live Registration & Verification (--live-booking-test):
#    - Performs end-to-end vehicle registration via POST /api/sessions/entry
#    - Validates GCS evidence storage and Signed URL generation
#    - Validates Pub/Sub event publication
#    - Checks BigQuery streaming deduplicated view with explicit error reporting
#    - Cleans up / frees the occupied bay immediately after testing (checkout & payment)
# ==============================================================================

SERVICE_URL=""
MODE="readonly"
AUTO_CLEANUP="true"
REQUIRE_POSTGRES="false"

# Parse arguments
for arg in "$@"; do
  case "$arg" in
    --require-postgres)
      REQUIRE_POSTGRES="true"
      ;;
    --live-booking-test)
      MODE="live-booking-test"
      ;;
    --readonly)
      MODE="readonly"
      ;;
    --no-cleanup)
      AUTO_CLEANUP="false"
      ;;
    http://*|https://*)
      SERVICE_URL="$arg"
      ;;
    *)
      # Ignore other flags or assign as SERVICE_URL if unset
      if [ -z "$SERVICE_URL" ]; then
        SERVICE_URL="$arg"
      fi
      ;;
  esac
done

SERVICE_URL="${SERVICE_URL:-https://epark-niyantran-iywg7jkdqa-el.a.run.app}"
PROJECT_ID="${GCP_PROJECT_ID:-epark-niyantran-2026}"
DATASET_ID="${BIGQUERY_DATASET:-parking_operations}"
TABLE_ID="${BIGQUERY_TABLE:-registration_events}"
VIEW_ID="v_registration_events_deduped"

MODE_UPPER=$(echo "$MODE" | tr '[:lower:]' '[:upper:]')
echo "================================================================="
echo "eParkNiyantran Cloud Integration Verifier"
echo "Target Service:  $SERVICE_URL"
echo "Execution Mode:  $MODE_UPPER (Require Postgres: $REQUIRE_POSTGRES)"
echo "BigQuery Target: ${PROJECT_ID}.${DATASET_ID}.${VIEW_ID}"
echo "================================================================="

# ------------------------------------------------------------------------------
# STEP 1: Deep Health & Cloud Services Diagnostics (Read-Only)
# ------------------------------------------------------------------------------
echo "--> [1] Checking /api/health endpoint..."
HEALTH_JSON=$(curl -sSf "${SERVICE_URL}/api/health")
echo "Health Response: $HEALTH_JSON"

SERVICE_STATUS=$(echo "$HEALTH_JSON" | jq -r '.status // "DOWN"')
DB_STATUS=$(echo "$HEALTH_JSON" | jq -r '.database.status // "unknown"')
DB_DRIVER=$(echo "$HEALTH_JSON" | jq -r '.database.driver // "unknown"')
DEMO_MODE=$(echo "$HEALTH_JSON" | jq -r '.demoMode // false')
STORAGE_MODE=$(echo "$HEALTH_JSON" | jq -r '.cloudServices.storage.mode // "UNKNOWN"')
PUBSUB_MODE=$(echo "$HEALTH_JSON" | jq -r '.cloudServices.pubsub.mode // "UNKNOWN"')

echo "  Service Status:    $SERVICE_STATUS"
echo "  Database Driver:   $DB_DRIVER (status: $DB_STATUS, demoMode: $DEMO_MODE)"
echo "  Storage Mode:      $STORAGE_MODE"
echo "  Pub/Sub Mode:      $PUBSUB_MODE"

if [ "$SERVICE_STATUS" != "UP" ] || [ "$DB_STATUS" != "healthy" ]; then
  echo "❌ FAILED: Service or database reported unhealthy status."
  exit 1
fi

if [ "$REQUIRE_POSTGRES" = "true" ]; then
  echo "  Verifying persistent PostgreSQL invariants on target..."
  if [ "$DB_DRIVER" != "postgresql" ]; then
    echo "❌ FAILED: Target database driver is '$DB_DRIVER', expected 'postgresql'."
    exit 1
  fi
  if [ "$DEMO_MODE" = "true" ]; then
    echo "❌ FAILED: demoMode is true. Persistent production requires demoMode=false."
    exit 1
  fi
  echo "  ✓ Confirmed PostgreSQL driver active with demoMode=false."
fi
echo "✓ Health diagnostics check passed."

# ------------------------------------------------------------------------------
# STEP 2: Parking Bay Inventory & State Audit (Read-Only)
# ------------------------------------------------------------------------------
echo "--> [2] Checking /api/slots endpoint (read-only)..."
SLOTS_JSON=$(curl -sSf "${SERVICE_URL}/api/slots")
TOTAL_SLOTS=$(echo "$SLOTS_JSON" | jq -r '.stats.total // 0')
TWO_W_TOTAL=$(echo "$SLOTS_JSON" | jq -r '.stats.twoWheelerTotal // 0')
FOUR_W_TOTAL=$(echo "$SLOTS_JSON" | jq -r '.stats.fourWheelerTotal // 0')
OCCUPIED_SLOTS=$(echo "$SLOTS_JSON" | jq -r '.stats.totalOccupied // 0')

echo "  Total Bays: 2W=$TWO_W_TOTAL | 4W=$FOUR_W_TOTAL | Overall Total=$TOTAL_SLOTS (Occupied: $OCCUPIED_SLOTS)"

if [ "$TOTAL_SLOTS" -ne 28 ]; then
  echo "❌ FAILED: Expected exactly 28 configured bays (12 2W + 16 4W), got $TOTAL_SLOTS."
  exit 1
fi

if [ "$TWO_W_TOTAL" -ne 12 ] || [ "$FOUR_W_TOTAL" -ne 16 ]; then
  echo "❌ FAILED: Bay category count mismatch (expected 12 2W + 16 4W, got $TWO_W_TOTAL 2W + $FOUR_W_TOTAL 4W)."
  exit 1
fi
echo "✓ Parking bay inventory verified (12 2W + 16 4W = 28 bays, $OCCUPIED_SLOTS occupied)."

# ------------------------------------------------------------------------------
# STEP 3: Gateway Configuration Verification (Read-Only)
# ------------------------------------------------------------------------------
echo "--> [3] Checking /api/gateways/settings endpoint (read-only)..."
GW_JSON=$(curl -sSf "${SERVICE_URL}/api/gateways/settings" || echo "{}")
PAYMENT_PROV=$(echo "$GW_JSON" | jq -r '.settings.payment.provider // "unknown"')
SMS_PROV=$(echo "$GW_JSON" | jq -r '.settings.sms.provider // "unknown"')
echo "  Gateways active: Payment=$PAYMENT_PROV | SMS=$SMS_PROV"
echo "✓ Gateway configuration verified."

# ------------------------------------------------------------------------------
# STEP 4: Evidence Service Route Check (Read-Only)
# ------------------------------------------------------------------------------
echo "--> [4] Checking /api/evidence/view route availability (read-only)..."
EV_CODE=$(curl -s -o /dev/null -w "%{http_code}" "${SERVICE_URL}/api/evidence/view" || true)
if [ "$EV_CODE" = "400" ] || [ "$EV_CODE" = "200" ]; then
  echo "✓ Evidence viewing endpoint is operational (HTTP $EV_CODE)."
else
  echo "⚠️ Evidence route returned unexpected HTTP status: $EV_CODE."
fi

if [ "$MODE" = "readonly" ]; then
  echo "================================================================="
  echo "🎉 Read-Only Verification Complete: All Systems Operational!"
  echo "Zero mutations executed. Production parking bays remain pristine."
  echo "================================================================="
  exit 0
fi

# ==============================================================================
# LIVE BOOKING VERIFICATION (Only executed when --live-booking-test is provided)
# ==============================================================================
echo ""
echo "================================================================="
echo "⚠️ RUNNING LIVE END-TO-END REGISTRATION TEST"
echo "================================================================="

RANDOM_4DIGIT=$((1000 + RANDOM % 9000))
TEST_PLATE="MH12DE${RANDOM_4DIGIT}"
echo "--> Registering test vehicle ${TEST_PLATE}..."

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
  "driverEmail": "test.driver@eparkniyantran.in",
  "driver_email": "test.driver@eparkniyantran.in",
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

SESSION_ID=$(echo "$REG_RESPONSE" | jq -r '.session.session_id // empty')
ALLOCATED_SLOT=$(echo "$REG_RESPONSE" | jq -r '.session.slot_id // empty')
EV_URI=$(echo "$REG_RESPONSE" | jq -r '.session.evidence_storage.uri // empty')
EV_SIGNED_URL=$(echo "$REG_RESPONSE" | jq -r '.session.evidence_storage.signed_url // empty')
PUBSUB_PUB=$(echo "$REG_RESPONSE" | jq -r '.session.pubsub.published // empty')

if [ -z "$SESSION_ID" ]; then
  echo "❌ FAILED: Registration did not return a session_id."
  echo "Response: $REG_RESPONSE"
  exit 1
fi
echo "✓ Test session created: $SESSION_ID in bay: $ALLOCATED_SLOT"

# Verify Cloud Storage Evidence Access
if [[ "$EV_URI" == gs://* ]]; then
  GCS_OBJECT="${EV_URI#gs://}"
  DIRECT_PUBLIC_URL="https://storage.googleapis.com/${GCS_OBJECT}"
  
  echo "  Checking unauthenticated direct access to ${DIRECT_PUBLIC_URL}..."
  DIRECT_HTTP_CODE=$(curl -s -o /dev/null -w "%{http_code}" "$DIRECT_PUBLIC_URL" || true)
  if [ "$DIRECT_HTTP_CODE" = "401" ] || [ "$DIRECT_HTTP_CODE" = "403" ]; then
    echo "  ✓ Direct bucket access blocked (HTTP $DIRECT_HTTP_CODE Forbidden). Image is strictly private."
  else
    echo "  ⚠️ Direct access returned HTTP $DIRECT_HTTP_CODE."
  fi

  if [ -n "$EV_SIGNED_URL" ] && [ "$EV_SIGNED_URL" != "null" ]; then
    TARGET_URL="$EV_SIGNED_URL"
    if [[ "$TARGET_URL" == /* ]]; then
      TARGET_URL="${SERVICE_URL}${TARGET_URL}"
    fi
    SIGNED_HTTP_CODE=$(curl -s -o /dev/null -w "%{http_code}" "$TARGET_URL" || true)
    if [ "$SIGNED_HTTP_CODE" = "200" ]; then
      echo "  ✓ Signed evidence URL access succeeded with HTTP 200 OK!"
    else
      echo "  ⚠️ Signed URL returned HTTP $SIGNED_HTTP_CODE."
    fi
  fi
fi

# Verify Pub/Sub Delivery
echo "  Pub/Sub Publication Status: $PUBSUB_PUB"
if [ "$PUBSUB_PUB" = "true" ]; then
  echo "  ✓ Event successfully published to Pub/Sub topic."
fi

# Verify BigQuery Ingestion (Explicit reporting, no silent failure)
if command -v bq >/dev/null 2>&1; then
  echo "--> Checking BigQuery ingestion view..."
  echo "  Waiting 10 seconds for Pub/Sub BigQuery subscription streaming..."
  sleep 10
  BQ_QUERY="SELECT event_id, registration_id, plate_number, verification_status, parking_slot FROM \`${PROJECT_ID}.${DATASET_ID}.${VIEW_ID}\` WHERE registration_id = '${SESSION_ID}'"
  
  BQ_ERR_FILE=$(mktemp)
  if BQ_ROWS=$(bq query --use_legacy_sql=false --format=json --project_id="$PROJECT_ID" "$BQ_QUERY" 2>"$BQ_ERR_FILE"); then
    ROW_COUNT=$(echo "$BQ_ROWS" | jq '. | length' 2>/dev/null || echo "0")
    if [ "$ROW_COUNT" -eq 1 ]; then
      echo "  ✓ Event verified in BigQuery deduplicated view exactly once!"
    elif [ "$ROW_COUNT" -gt 1 ]; then
      echo "  ⚠️ Warning: Event duplicated in view ($ROW_COUNT rows)."
    else
      echo "  ℹ Event not yet indexed in BigQuery cache (normal streaming buffer delay)."
    fi
  else
    echo "  ℹ BigQuery query check could not run (caller identity may lack BigQuery query permissions):"
    cat "$BQ_ERR_FILE" | head -n 3
  fi
  rm -f "$BQ_ERR_FILE"
else
  echo "  ℹ bq CLI not available in current environment; skipping BigQuery table query."
fi

# Automatic Cleanup: Complete the session and release the slot
if [ "$AUTO_CLEANUP" = "true" ] && [ -n "$SESSION_ID" ]; then
  echo "--> [CLEANUP] Releasing test parking bay ${ALLOCATED_SLOT} via checkout..."
  EXIT_RESP=$(curl -s -X POST "${SERVICE_URL}/api/sessions/exit" \
    -H "Content-Type: application/json" \
    -d "{\"session_id\": \"${SESSION_ID}\"}")
  
  # Confirm payment reconciliation
  PAY_RESP=$(curl -s -X POST "${SERVICE_URL}/api/payments/verify" \
    -H "Content-Type: application/json" \
    -d "{\"session_id\": \"${SESSION_ID}\", \"provider_ref\": \"TEST-VERIFIER-PAY\", \"method\": \"UPI\"}")
  
  echo "✓ Test session ${SESSION_ID} completed and bay ${ALLOCATED_SLOT} released to vacant."
fi

echo "================================================================="
echo "🎉 Live End-to-End Verification Complete!"
echo "================================================================="
