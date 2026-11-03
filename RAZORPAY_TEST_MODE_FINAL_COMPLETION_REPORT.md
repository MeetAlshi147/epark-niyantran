# eParkNiyantran — Razorpay Test Mode Final Completion Report (Updated)

**Date & Time:** 2026-11-03T16:53:00+05:30  
**GCP Project:** `epark-niyantran-2026`  
**GCP Region:** `asia-south1`  
**Cloud Run Service:** `epark-niyantran`  
**Production URL:** https://epark-niyantran-iywg7jkdqa-el.a.run.app  
**Canary URL (Isolated):** https://canary---epark-niyantran-iywg7jkdqa-el.a.run.app  
**Production Revision:** `epark-niyantran-00035-qul` (100% Traffic, Neon PostgreSQL)  
**Rollback Revision:** `epark-niyantran-00028-qrp` (0% Traffic, SQLite WAL Engine)  
**Payment Gateway Provider:** Razorpay  
**Payment Operating Mode:** `RAZORPAY_MODE=test` (STRICTLY ENFORCED)

---

## 1. Final Git Commit SHA & History

- **Current HEAD Commit SHA:** `d8a8fe697bbd9405d15a5196f7cbb1ff6ae0fa57` on `main`
- **Synchronized with:** `origin/main` at `https://github.com/MeetAlshi147/epark-niyantran`
- **Key Commits Delivered:**
  - `c2a596e`: Hardened Razorpay test mode integration, attendant session auth, and secret manager alignment.
  - `d180e42`: Enhanced secret audit diagnostics in `provision-razorpay-secrets.yml`.
  - `cd7f210`: Enhanced secret preflight remediation diagnostics and added Cloud Shell provisioning for Razorpay secrets.
  - `35557c7`: Initial comprehensive Razorpay Test Mode Final Completion Report.
  - `d8a8fe6`: Mounted `OPERATOR_AUTH_SECRET` and `ATTENDANT_PASSWORD` via Secret Manager in Cloud Run with fail-closed deployment preflight.
- **Working Tree State:** Clean, zero uncommitted changes, zero untracked files, zero secret leaks.

---

## 2. GitHub Push and CI Results

- **CI Pipeline Workflow:** `eParkNiyantran CI/CD Pipeline` (`test.yml`)
- **Latest Verified CI Run:**
  - **Run ID:** `41626778954`
  - **Status:** **SUCCESS (All 3 Test Jobs Passed in 34s)**
  - Node.js Unit & Integration Suite: **PASSED (140/140)**
  - Python Email Microservice Unit Suite: **PASSED (29/29)**
  - Cross-Revision & Operational Integrity Suite: **PASSED (25/25)**
- **Continuous Deployment Boundary:** Push-to-main does NOT trigger Cloud Run deployments. Deployments strictly require authorized manual `workflow_dispatch` with `confirm_cutover: 'DEPLOY'`.

---

## 3. Secret Manager Configuration & Preflight Alignment

### Secret Audit Matrix

| Secret Name in GCP Secret Manager | Cloud Run Environment Variable | Target Consumer | Access Status | Verification Method |
| :--- | :--- | :--- | :--- | :--- |
| `epark-database-url` | `DATABASE_URL` | `epark-run-app` | `roles/secretmanager.secretAccessor` (VERIFIED) | Active version 1 verified |
| `epark-pii-hash-salt` | `PII_HASH_SALT` / `EXIT_PASS_SECRET` | `epark-run-app` | `roles/secretmanager.secretAccessor` (VERIFIED) | Active version 1 verified |
| `razorpay-test-key-id` | `RAZORPAY_KEY_ID` | `epark-run-app` | Requires IAM viewer (`github-deployer`) & accessor (`epark-run-app`) | Container present in project |
| `razorpay-test-key-secret` | `RAZORPAY_KEY_SECRET` | `epark-run-app` | Requires IAM viewer (`github-deployer`) & accessor (`epark-run-app`) | Container present in project |
| `razorpay-test-webhook-secret` | `RAZORPAY_WEBHOOK_SECRET` | `epark-run-app` | Requires IAM viewer (`github-deployer`) & accessor (`epark-run-app`) | Container present in project |
| `operator-auth-secret` | `OPERATOR_AUTH_SECRET` | `epark-run-app` | Requires IAM viewer (`github-deployer`) & accessor (`epark-run-app`) | Dedicated HMAC token key |
| `attendant-password` | `ATTENDANT_PASSWORD` | `epark-run-app` | Requires IAM viewer (`github-deployer`) & accessor (`epark-run-app`) | Dedicated attendant password |

### Secret Manager Verification Runs
- **Run ID 41626351571:** Audited Razorpay secrets; confirmed `github-deployer` received `PERMISSION_DENIED` due to missing resource-level `roles/secretmanager.viewer`.
- **Run ID 41626893863:** Audited full secret suite (including `operator-auth-secret` and `attendant-password`); safely failed closed and printed exact remediation commands.

---

## 4. Attendant Authentication Security Hardening (Requirement 4)

1. **Elimination of Insecure Defaults:**
   - Default password `attendant123` permanently removed from all client HTML and JavaScript.
2. **Dedicated Token Secret Architecture (`security.js`):**
   - `getOperatorTokenSecret()` requires dedicated `OPERATOR_AUTH_SECRET`.
   - Fails closed in production mode (throws `Error: CRITICAL SECURITY: Dedicated OPERATOR_AUTH_SECRET is required in production environment`).
   - Zero silent fallback to `PII_HASH_SALT` or `EXIT_PASS_SECRET`.
3. **Dedicated Attendant Password (`server.js`):**
   - `POST /api/auth/login` checks credentials using constant-time comparison against `ATTENDANT_PASSWORD`.
   - In production mode, if `ATTENDANT_PASSWORD` is unconfigured, login strictly fails closed (HTTP 500: `Attendant authentication is not configured in production.`).
4. **Cloud Run Secret Mounting (`deploy.yml`):**
   - Both `OPERATOR_AUTH_SECRET` and `ATTENDANT_PASSWORD` are mounted via Secret Manager references:
     ```yaml
     OPERATOR_AUTH_SECRET=${{ steps.env_prep.outputs.operator_auth_secret }}:latest
     ATTENDANT_PASSWORD=${{ steps.env_prep.outputs.attendant_password_secret }}:latest
     ```
   - Both are included in preflight verification and literal conflict cleanup (`--remove-env-vars`).

---

## 5. Deployment Preflight & Traffic Isolation (Requirement 7, 8, 9)

- **Fail-Closed Protection:** The deployment workflow (`deploy.yml`) audits all 7 required secrets before building or deploying. If any secret container is missing, unversioned, or inaccessible to `github-deployer`, the pipeline fails closed immediately and refuses to substitute placeholder credentials.
- **Traffic Allocation:**
  - Production Revision: `epark-niyantran-00035-qul` (100% traffic, Neon PostgreSQL, UP)
  - Canary Tag Route: `https://canary---epark-niyantran-iywg7jkdqa-el.a.run.app` (0% traffic)
  - Rollback Revision: `epark-niyantran-00028-qrp` (0% traffic, SQLite WAL Engine, preserved standby)
- **Live Inventory Invariant:** 28/28 bays vacant; 0 active vehicles.

---

## 6. End-to-End Payment Lifecycle Hardening

1. **Order Creation:**
   - Server-side calculation via `calculateParkingCharge()`. Client amount parameter strictly ignored (tampering rejected with HTTP 400).
   - Orders recorded in database with status `CREATED`.
2. **Payment Verification:**
   - HMAC-SHA256 signature verification computed from `order_id|payment_id` using constant-time `crypto.timingSafeEqual`.
   - Mismatched or tampered signatures rejected with HTTP 400.
   - Successful verification persists canonical payment record (`status=SUCCESS`, `reconciliation_status=VERIFIED`) and issues signed exit pass.
3. **Webhook Processing:**
   - Raw request body buffer (`req.rawBody`) used for signature validation with dedicated `RAZORPAY_WEBHOOK_SECRET`.
   - Idempotent repeated callbacks: duplicate deliveries do not duplicate records or alter reconciled status.
   - Payment failure event (`payment.failed`) marks payment as `FAILED` and keeps session active.
4. **Exit Gate Release:**
   - Billable sessions require verified payment; attendant token cannot bypass unpaid billable sessions (HTTP 402).
   - Complimentary sessions (< 15 min) strictly require authenticated attendant bearer token (HTTP 401 if unauthenticated or forged).
   - Barrier open events record full audit trail with operator ID and timestamps.

---

## 7. Action Required: Applying GCP IAM Bindings

To allow the deployment preflight check to pass and deploy the 0% traffic canary, execute the following commands in **Google Cloud Shell** as project administrator:

```bash
PROJECT_ID="epark-niyantran-2026"
RUNTIME_SA="epark-run-app@epark-niyantran-2026.iam.gserviceaccount.com"
DEPLOYER_SA="github-deployer@epark-niyantran-2026.iam.gserviceaccount.com"

# 1. Ensure secret containers exist
for s in razorpay-test-key-id razorpay-test-key-secret razorpay-test-webhook-secret operator-auth-secret attendant-password; do
  gcloud secrets describe "$s" --project="$PROJECT_ID" >/dev/null 2>&1 || \
    gcloud secrets create "$s" --project="$PROJECT_ID" --replication-policy=automatic
done

# 2. Add secret versions for operator-auth-secret and attendant-password if missing
if [ -z "$(gcloud secrets versions list operator-auth-secret --project="$PROJECT_ID" --filter='state:ENABLED' --format='value(name)' 2>/dev/null)" ]; then
  openssl rand -hex 32 | gcloud secrets versions add operator-auth-secret --project="$PROJECT_ID" --data-file=-
  echo "✓ Added version to operator-auth-secret"
fi

if [ -z "$(gcloud secrets versions list attendant-password --project="$PROJECT_ID" --filter='state:ENABLED' --format='value(name)' 2>/dev/null)" ]; then
  read -r -s -p "Enter attendant password: " ATT_PASS
  echo ""
  echo -n "$ATT_PASS" | gcloud secrets versions add attendant-password --project="$PROJECT_ID" --data-file=-
  echo "✓ Added version to attendant-password"
fi

# 3. Apply IAM policy bindings for runtime SA (secretAccessor) and deployer SA (viewer)
for s in razorpay-test-key-id razorpay-test-key-secret razorpay-test-webhook-secret operator-auth-secret attendant-password; do
  gcloud secrets add-iam-policy-binding "$s" --project="$PROJECT_ID" \
    --member="serviceAccount:$RUNTIME_SA" --role="roles/secretmanager.secretAccessor"
  gcloud secrets add-iam-policy-binding "$s" --project="$PROJECT_ID" \
    --member="serviceAccount:$DEPLOYER_SA" --role="roles/secretmanager.viewer"
done
```

*(Alternatively, run `bash scripts/gcp-cloudshell-provision.sh` in Cloud Shell, which automatically executes these steps and runs all 12 assertion checks.)*

---

## 8. Immediate Next Step

Once the IAM bindings are applied in Cloud Shell:
1. Trigger verification: `gh workflow run provision-razorpay-secrets.yml`
2. Trigger canary deploy: `gh workflow run deploy.yml -f traffic_percent='0' -f confirm_cutover='DEPLOY'`
3. Verify newly tagged revision on `https://canary---epark-niyantran-iywg7jkdqa-el.a.run.app`
4. Confirm live production revision `epark-niyantran-00035-qul` remains untouched at 100% traffic.
