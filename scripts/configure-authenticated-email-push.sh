#!/usr/bin/env bash
set -euo pipefail

# ==============================================================================
# eParkNiyantran: Configure Authenticated Pub/Sub Push for Email Service
#
# Purpose:
# Configures secure, authenticated OIDC Pub/Sub push delivery from topic
# 'parking-email-notifications' to Cloud Run service 'send-parking-entry-email'
# WITHOUT exposing the Cloud Run service to unauthenticated public internet traffic.
#
# Security Guarantees:
# 1. Cloud Run service 'send-parking-entry-email' remains strictly private.
# 2. Uses a dedicated, least-privilege service account:
#    pubsub-email-push@<PROJECT_ID>.iam.gserviceaccount.com
#    (Avoids overloading Compute Engine default SA).
# 3. Dedicated SA is granted 'roles/run.invoker' strictly on 'send-parking-entry-email'.
# 4. Google Cloud Pub/Sub Service Agent is granted 'roles/iam.serviceAccountTokenCreator'
#    strictly on the dedicated SA to mint OIDC identity tokens.
# 5. Pub/Sub subscription 'parking-email-notifications-push' is configured with:
#    --push-endpoint="<EMAIL_SERVICE_URL>"
#    --push-auth-service-account="<DEDICATED_INVOKER_SA>"
#    --push-auth-token-audience="<EMAIL_SERVICE_URL>"
# 6. Main application runtime SA (492781508307-compute@developer.gserviceaccount.com)
#    is granted 'roles/pubsub.publisher' strictly on 'parking-email-notifications'.
# ==============================================================================

PROJECT_ID="${GCP_PROJECT_ID:-epark-niyantran-2026}"
PROJECT_NUMBER="${GCP_PROJECT_NUMBER:-492781508307}"
REGION="${GCP_REGION:-asia-south1}"
SERVICE_NAME="send-parking-entry-email"
TOPIC_NAME="parking-email-notifications"
SUBSCRIPTION_NAME="parking-email-notifications-push"
DEDICATED_SA_NAME="pubsub-email-push"
INVOKER_SA="${DEDICATED_SA_NAME}@${PROJECT_ID}.iam.gserviceaccount.com"
APP_RUNTIME_SA="${PROJECT_NUMBER}-compute@developer.gserviceaccount.com"
PUBSUB_SERVICE_AGENT="service-${PROJECT_NUMBER}@gcp-sa-pubsub.iam.gserviceaccount.com"

echo "================================================================="
echo "eParkNiyantran: Authenticated Pub/Sub Push Configuration"
echo "Project: $PROJECT_ID ($PROJECT_NUMBER)"
echo "Region: $REGION"
echo "Email Service: $SERVICE_NAME"
echo "Topic: $TOPIC_NAME"
echo "Subscription: $SUBSCRIPTION_NAME"
echo "Dedicated Invoker SA: $INVOKER_SA"
echo "App Runtime SA: $APP_RUNTIME_SA"
echo "================================================================="

# Step 1: Ensure Pub/Sub Topic exists & Bind Topic-Level Publisher IAM
echo "--> [1/6] Verifying Pub/Sub topic '$TOPIC_NAME'..."
if gcloud pubsub topics describe "$TOPIC_NAME" --project="$PROJECT_ID" >/dev/null 2>&1; then
  echo "    Topic '$TOPIC_NAME' exists."
else
  echo "    Creating topic '$TOPIC_NAME'..."
  gcloud pubsub topics create "$TOPIC_NAME" --project="$PROJECT_ID"
  echo "    Topic created."
fi

echo "--> [2/6] Binding 'roles/pubsub.publisher' on '$TOPIC_NAME' to runtime SA '$APP_RUNTIME_SA'..."
gcloud pubsub topics add-iam-policy-binding "$TOPIC_NAME" \
  --member="serviceAccount:$APP_RUNTIME_SA" \
  --role="roles/pubsub.publisher" \
  --project="$PROJECT_ID" \
  --quiet
echo "    Topic-level publisher role successfully bound."

# Step 2: Fetch Cloud Run Service URL
echo "--> [3/6] Fetching URL for Cloud Run service '$SERVICE_NAME'..."
SERVICE_URL=$(gcloud run services describe "$SERVICE_NAME" \
  --region="$REGION" \
  --project="$PROJECT_ID" \
  --format='value(status.url)')

if [ -z "$SERVICE_URL" ]; then
  echo "ERROR: Could not retrieve URL for service '$SERVICE_NAME' in region '$REGION'."
  exit 1
fi
echo "    Found service URL: $SERVICE_URL"

# Step 3: Ensure Dedicated Service Account Exists
echo "--> [4/6] Verifying dedicated service account '$INVOKER_SA'..."
if gcloud iam service-accounts describe "$INVOKER_SA" --project="$PROJECT_ID" >/dev/null 2>&1; then
  echo "    Dedicated service account '$INVOKER_SA' exists."
else
  echo "    Creating dedicated service account '$DEDICATED_SA_NAME'..."
  gcloud iam service-accounts create "$DEDICATED_SA_NAME" \
    --display-name="eParkNiyantran Pub/Sub Email Push Invoker" \
    --description="Dedicated SA for authenticated Pub/Sub push to send-parking-entry-email" \
    --project="$PROJECT_ID" \
    --quiet
  echo "    Dedicated service account created."
fi

# Step 4: Grant Cloud Run Invoker role on send-parking-entry-email to Dedicated SA
echo "--> [5/6] Granting 'roles/run.invoker' on '$SERVICE_NAME' to '$INVOKER_SA'..."
gcloud run services add-iam-policy-binding "$SERVICE_NAME" \
  --region="$REGION" \
  --project="$PROJECT_ID" \
  --member="serviceAccount:$INVOKER_SA" \
  --role="roles/run.invoker" \
  --quiet
echo "    Invoker role binding applied."

# Step 5: Grant Token Creator role on Dedicated SA to Pub/Sub Service Agent
echo "--> [6/6] Granting 'roles/iam.serviceAccountTokenCreator' on '$INVOKER_SA' to Pub/Sub service agent..."
gcloud iam service-accounts add-iam-policy-binding "$INVOKER_SA" \
  --member="serviceAccount:$PUBSUB_SERVICE_AGENT" \
  --role="roles/iam.serviceAccountTokenCreator" \
  --project="$PROJECT_ID" \
  --quiet
echo "    Token Creator role granted to $PUBSUB_SERVICE_AGENT."

# Step 6: Create or Update Authenticated Push Subscription Safely
echo "--> [6/6] Verifying Pub/Sub push subscription '$SUBSCRIPTION_NAME'..."
if gcloud pubsub subscriptions describe "$SUBSCRIPTION_NAME" --project="$PROJECT_ID" >/dev/null 2>&1; then
  echo "    Existing subscription '$SUBSCRIPTION_NAME' detected."
  echo "    Updating push endpoint, OIDC service account, audience, and ack-deadline..."
  if ! gcloud pubsub subscriptions update "$SUBSCRIPTION_NAME" \
    --push-endpoint="$SERVICE_URL" \
    --push-auth-service-account="$INVOKER_SA" \
    --push-auth-token-audience="$SERVICE_URL" \
    --ack-deadline=60 \
    --project="$PROJECT_ID" --quiet; then
      echo "    Warning: Direct update failed (e.g. topic mismatch or subscription type change). Re-creating subscription cleanly..."
      gcloud pubsub subscriptions delete "$SUBSCRIPTION_NAME" --project="$PROJECT_ID" --quiet
      gcloud pubsub subscriptions create "$SUBSCRIPTION_NAME" \
        --topic="$TOPIC_NAME" \
        --push-endpoint="$SERVICE_URL" \
        --push-auth-service-account="$INVOKER_SA" \
        --push-auth-token-audience="$SERVICE_URL" \
        --ack-deadline=60 \
        --project="$PROJECT_ID" --quiet
  fi
  echo "    Subscription '$SUBSCRIPTION_NAME' updated successfully."
else
  echo "    Creating new subscription '$SUBSCRIPTION_NAME'..."
  gcloud pubsub subscriptions create "$SUBSCRIPTION_NAME" \
    --topic="$TOPIC_NAME" \
    --push-endpoint="$SERVICE_URL" \
    --push-auth-service-account="$INVOKER_SA" \
    --push-auth-token-audience="$SERVICE_URL" \
    --ack-deadline=60 \
    --project="$PROJECT_ID" --quiet
  echo "    Subscription '$SUBSCRIPTION_NAME' created successfully."
fi

# Verification step
echo "--> Verifying subscription configuration..."
gcloud pubsub subscriptions describe "$SUBSCRIPTION_NAME" \
  --project="$PROJECT_ID" \
  --format="yaml(name,topic,pushConfig.pushEndpoint,pushConfig.oidcToken.serviceAccountEmail,pushConfig.oidcToken.audience,ackDeadlineSeconds)"

echo "================================================================="
echo "✓ Authenticated Pub/Sub push successfully configured!"
echo "  Target URL: $SERVICE_URL"
echo "  Dedicated Auth SA: $INVOKER_SA"
echo "  OIDC Audience: $SERVICE_URL"
echo "  Cloud Run Security: Private (No unauthenticated access)"
echo "  App Publisher IAM: Topic-level roles/pubsub.publisher on $TOPIC_NAME"
echo "================================================================="
