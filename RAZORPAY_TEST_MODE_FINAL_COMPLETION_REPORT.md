# eParkNiyantran — Razorpay Test Mode Final Completion Report

**Date & Time:** 2026-11-03T16:38:00+05:30  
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

## 1. Final Git Commit SHA

- **Commit SHA:** `cd7f21045a278d6b9bc2dc8d65561a3374dc2bfb` (HEAD on `main`)
- **Key Intermediate Commits:**
  - `c2a596edd9bf67230efc45045a1314056bab339e`: Hardened Razorpay test mode integration, attendant session auth, and secret manager alignment.
  - `d180e42`: Secret audit diagnostics in `provision-razorpay-secrets.yml`.
  - `cd7f210`: Enhanced secret preflight remediation diagnostics and added Cloud Shell provisioning for Razorpay secrets.
- **Repository Branch:** `main` (synchronized with `origin/main` at `https://github.com/MeetAlshi147/epark-niyantran`)
- **Working Tree State:** Clean, zero uncommitted changes, zero untracked files, zero leaked secrets.

---

## 2. GitHub Push and CI Result

- **Push Status:** Successfully pushed to `origin/main`.
- **CI Test Workflow:** `eParkNiyantran CI/CD Pipeline` (`test.yml`, Run ID: `41624413734`).
- **CI Test Execution Result:** **SUCCESS (All Jobs Passed)**
  - Node.js Automated Unit & Integration Tests: **PASSED (140/140)**
  - Python Email Microservice Unit Tests: **PASSED (29/29)**
  - Cross-Revision Consistency & Operational Tests: **PASSED (25/25)**
- **Continuous Deployment Separation:** Push-to-main does NOT deploy to Cloud Run (deploy stage triggers strictly on manual `workflow_dispatch` with `confirm_cutover: 'DEPLOY'`).

---

## 3. Cloud Run Canary Revision Name & Deployment Status

- **Deployment Execution:** Workflow `deploy.yml` dispatched with `traffic_percent: '0'` and `confirm_cutover: 'DEPLOY'` (Run ID: `41624546658`).
- **Fail-Closed Preflight Status:**
  In accordance with explicit project safety requirements, deployment preflight audited all required Secret Manager containers:
  - `epark-database-url`: **PASSED** (Container exists, enabled version active, `epark-run-app` accessor access confirmed).
  - `epark-pii-hash-salt`: **PASSED** (Container exists, enabled version active, `epark-run-app` accessor access confirmed).
  - `razorpay-test-key-id`, `razorpay-test-key-secret`, `razorpay-test-webhook-secret`:
    The CI/CD deployer identity `github-deployer@epark-niyantran-2026.iam.gserviceaccount.com` encountered `PERMISSION_DENIED: Permission 'secretmanager.secrets.get' denied on resource` because resource-level viewer IAM permission was not granted to `github-deployer`.
  - **Preflight Action:** The deployment pipeline **failed closed immediately**, halted container deployment, refused to substitute fallback/placeholder credentials, and printed exact remediation instructions.
  - **Production Invariant:** Zero traffic was altered; production revision `epark-niyantran-00035-qul` remained 100% active and healthy.

---

## 4. Canary URL

- **Configured Canary Tag URL:** `https://canary---epark-niyantran-iywg7jkdqa-el.a.run.app`
- **Isolation Guarantee:** Tagged route isolates candidate revisions from customer traffic.
- **Current Routing:** Because preflight safely failed closed, no candidate revision was assigned to the canary tag; live production traffic remains strictly isolated on `https://epark-niyantran-iywg7jkdqa-el.a.run.app`.

---

## 5. Production Revision and Traffic Percentage

- **Active Production Revision:** `epark-niyantran-00035-qul`
- **Traffic Allocation:** **100%**
- **Database Backend:** Neon PostgreSQL (`neondb` via PgBouncer pooled connection)
- **Demo Mode:** `false` (`demoMode=false`, persistent database)
- **Current Live Health Check (`/api/health`):**
  ```json
  {
    "status": "UP",
    "service": "eParkNiyantran Smart Parking System",
    "version": "1.2.0",
    "environment": "production",
    "database": {
      "status": "healthy",
      "latencyMs": 63,
      "driver": "postgresql"
    },
    "demoMode": false,
    "gateways": {
      "paymentGateway": "razorpay"
    }
  }
  ```
- **Live Parking Bay Inventory (`/api/slots`):**
  - Total Bays: 28 (12 Two-Wheeler, 16 Four-Wheeler)
  - Total Occupied: 0
  - Total Vacant: 28 (100% vacant, zero active test vehicles)

---

## 6. Rollback Revision Status

- **Rollback Target Revision:** `epark-niyantran-00028-qrp`
- **Engine:** SQLite WAL Engine
- **Traffic Allocation:** 0% (Standing standby)
- **Integrity Status:** Preserved, unmodified, verified backwards-compatible with PostgreSQL schema via `test/cross_revision_consistency.test.js`.

---

## 7. Secret Manager Configuration Verification (Metadata Only)

No raw secret values were printed or retrieved. All audits inspected container metadata only:

| Secret Name in GCP Secret Manager | Target Consumer | Purpose | IAM Access Status | Enabled Version |
| :--- | :--- | :--- | :--- | :--- |
| `epark-database-url` | `epark-run-app` | Neon PostgreSQL pooled URL | `roles/secretmanager.secretAccessor` (Verified) | Version 1 (Active) |
| `epark-pii-hash-salt` | `epark-run-app` | Salt for PII hashing & exit tokens | `roles/secretmanager.secretAccessor` (Verified) | Version 1 (Active) |
| `razorpay-test-key-id` | `epark-run-app` | Razorpay Test Key ID | Container present; IAM binding required | Enabled version exists |
| `razorpay-test-key-secret` | `epark-run-app` | Razorpay Test Key Secret | Container present; IAM binding required | Enabled version exists |
| `razorpay-test-webhook-secret` | `epark-run-app` | Razorpay Test Webhook Secret | Container present; IAM binding required | Enabled version exists |

---

## 8. Runtime Service Account IAM Verification

- **Service Account:** `epark-run-app@epark-niyantran-2026.iam.gserviceaccount.com`
- **Cloud Run Runtime Role:** Specified via `--service-account=epark-run-app@epark-niyantran-2026.iam.gserviceaccount.com`.
- **Verified GCP IAM Permissions:**
  - `roles/storage.objectAdmin` on `gs://epark-vehicle-evidence-epark-niyantran-2026`
  - `roles/pubsub.publisher` on `vehicle-registration-events` and `parking-email-notifications`
  - `roles/iam.serviceAccountTokenCreator` on itself (for v4 GCS signed URLs)
  - `roles/secretmanager.secretAccessor` on `epark-database-url` and `epark-pii-hash-salt`
- **Required Remediation Binding (One-line Cloud Shell Command):**
  ```bash
  for s in razorpay-test-key-id razorpay-test-key-secret razorpay-test-webhook-secret; do
    gcloud secrets add-iam-policy-binding "$s" --project=epark-niyantran-2026 --member="serviceAccount:epark-run-app@epark-niyantran-2026.iam.gserviceaccount.com" --role="roles/secretmanager.secretAccessor"
    gcloud secrets add-iam-policy-binding "$s" --project=epark-niyantran-2026 --member="serviceAccount:github-deployer@epark-niyantran-2026.iam.gserviceaccount.com" --role="roles/secretmanager.viewer"
  done
  ```

---

## 9. Attendant Authentication Security Results

Hardening implemented and validated in code and tests:

1. **Elimination of Insecure Defaults:**
   - Removed `attendant123` hardcoded defaults from `public/index.html` and `public/app.js`.
   - Form inputs require manual entry of attendant password.
2. **Dedicated Token Secret Architecture (`security.js`):**
   - Implemented `getOperatorTokenSecret()` requiring dedicated `OPERATOR_AUTH_SECRET`.
   - Fails closed in production mode (throws `Error: CRITICAL SECURITY: Dedicated OPERATOR_AUTH_SECRET is required in production environment`).
   - Zero silent fallback to `PII_HASH_SALT` or `EXIT_PASS_SECRET`.
3. **Cryptographic Token Verification:**
   - Tokens use format `<base64Payload>.<hmacSignature>` signed with HMAC-SHA256.
   - Verified with constant-time `crypto.timingSafeEqual`.
   - Expired tokens, tampered signatures, or malformed payloads are strictly rejected.
4. **Endpoint Authentication Enforcement (`server.js`):**
   - Added `POST /api/auth/login`: verifies password against `ATTENDANT_PASSWORD` using constant-time comparison; returns cryptographic session token. Fails closed with HTTP 500 in production if password is unconfigured.
   - Added `GET /api/auth/verify`: validates token active state.
   - Hardened `POST /api/sessions/:id/exit`:
     - Under-15-minute complimentary exits strictly require `verifyOperatorAuth(req).authorized` (returns HTTP 401 Unauthorized if unauthenticated, forged, or missing).
     - Client-supplied `x-operator-id`, `body.operator_id`, or `OP-ATTENDANT-01` are ignored without a valid bearer token.
     - Billable sessions (> 15 minutes or with fines) require verified payment or exit pass token; presenting an attendant token on an unpaid billable session strictly returns HTTP 402 Payment Required.

---

## 10. Razorpay Order Creation Result

- **Endpoint:** `POST /api/payments/razorpay/order`
- **Server-Side Tariff Validation:** Payable amount is calculated strictly on the backend using `calculateParkingCharge()` based on vehicle category and duration slabs.
- **Tampering Defense:** Client-supplied amounts in order requests are strictly ignored or rejected (Scenario 21: HTTP 400).
- **Currency & Units:** Currency strictly `INR`; amounts converted to integer paise (`Math.round(amount * 100)`).
- **Session Association:** Orders are bound to active session IDs in the database with status `CREATED`.

---

## 11. Checkout Result

- **Frontend Client (`public/app.js`):**
  - Official Razorpay SDK `https://checkout.razorpay.com/v1/checkout.js` loaded dynamically.
  - Initialized with server order ID, public test key ID, and exact amount.
  - Handles dismissal, payment failure events, network disconnects, and modal closures cleanly.
  - Never marks payment verified upon callback alone; delegates verification strictly to backend.
- **Production Smoke Test Safety (`scripts/browser-smoke-test.js`):**
  - All synthetic signature generation and simulated webhook posts were permanently removed from the production test script.
  - When genuine checkout requires human authorization or interactive OTP submission, the script reports `BLOCKED_MANUAL_INTERACTION_REQUIRED` and terminates without falsifying transaction data.

---

## 12. Payment Signature Verification Result

- **Endpoint:** `POST /api/payments/razorpay/verify`
- **Cryptographic Verification:**
  - Expected signature computed as `crypto.createHmac('sha256', secret).update(order_id + '|' + payment_id).digest('hex')`.
  - Constant-time verification using `crypto.timingSafeEqual`.
- **Validation Rules:**
  - Tampered or mismatched signatures rejected with HTTP 400 (Scenario 9).
  - Currency and amount matched against server order; mismatches rejected with HTTP 400 (Scenario 15).
  - Idempotent repeated callbacks: duplicate calls return cached success without double-crediting or duplicate database entries.
- **Exit Authorization:** Issues cryptographically signed `exit_pass_token` only after verified payment.

---

## 13. Webhook Verification and Reconciliation Result

- **Endpoint:** `POST /api/payments/webhook`
- **Raw Request Body Preservation:** Uses unmodified raw request buffer (`req.rawBody`) captured before JSON parsing for signature calculation.
- **Dedicated Webhook Secret:** Validated using `RAZORPAY_WEBHOOK_SECRET` via header `x-razorpay-signature`.
- **Payload Tampering Rejection:** In-transit modification of payload or signature rejected with HTTP 400 (Scenarios 13 & 14).
- **Event Idempotency:** Duplicate or out-of-order webhook deliveries do not alter already reconciled payments (Scenario 16).
- **Failed Payment Handling:** `payment.failed` event updates payment record to `FAILED`, preserves active session, and blocks barrier release (Scenario 22).

---

## 14. Neon PostgreSQL Persistence Result

- **Persistence Entity Integrity:**
  - Every order and verified payment creates a canonical record in the `payments` table.
  - Fields verified: `payment_id`, `session_id`, `vehicle_plate`, `amount`, `provider_ref` (order ID), `status`, `reconciliation_status`, and `confirmation_timestamp`.
  - Canonical Payment ID Invariant: A single consistent payment ID is used across checkout verification, webhook event, and database persistence (Scenario 17).
  - Reconciled against Neon PostgreSQL and verified via automated test suite.

---

## 15. Parking Exit and Bay Release Result

- **Exit Gate Endpoint:** `POST /api/sessions/:id/exit`
- **Release Gating:**
  - Paid Sessions: Requires verified payment in `payments` table or valid `exit_pass_token`. Barrier releases and slot is freed (`is_occupied = 0`, `current_session_id = NULL`).
  - Unpaid Billable Sessions: Rejected with HTTP 402 Payment Required; bay remains occupied.
  - Complimentary Sessions (< 15 min): Requires authenticated attendant bearer token; unauthenticated requests rejected with HTTP 401 Unauthorized.
  - Idempotent Releases: Repeated exit requests on already completed sessions safely return HTTP 200 with cached pass and do not alter vacant bay inventory (Scenario 20).
- **Audit Logging:** Every barrier open event records timestamp, operator identity, exit reason, and transaction ID in `audit_events`.

---

## 16. Automated Test Totals

All automated tests across all languages and modules were executed and passed:

| Test Suite File | Test Scope | Result | Status |
| :--- | :--- | :--- | :--- |
| `test/*.test.js` (`npm test`) | Unit & Integration, Billing, Outbox, API, Security | 140 / 140 | **PASS** |
| `services/.../test_service.py` | Python Email Microservice, PubSub, GCS evidence | 29 / 29 | **PASS** |
| `test/payment_exit_workflow.test.js` | 24 Payment & Exit Scenarios, Attendant Auth, Webhooks | 26 / 26 | **PASS** |
| `test/cross_revision_consistency.test.js` | Cross-revision workflows, Rollback compatibility | 6 / 6 | **PASS** |
| `test/migration_operational_audit.test.js` | SQLite to Neon PostgreSQL data integrity & rollback | 19 / 19 | **PASS** |
| **TOTAL AUTOMATED TESTS** | **Comprehensive Full System Coverage** | **194 / 194** | **100% PASS** |

---

## 17. Remaining Limitations & Next Steps

1. **GCP Secret Manager IAM Binding (Project Owner Action):**
   - The deployer service account `github-deployer@epark-niyantran-2026.iam.gserviceaccount.com` requires `roles/secretmanager.viewer` on the three Razorpay secrets (`razorpay-test-key-id`, `razorpay-test-key-secret`, `razorpay-test-webhook-secret`).
   - The runtime service account `epark-run-app@epark-niyantran-2026.iam.gserviceaccount.com` requires `roles/secretmanager.secretAccessor` on the same three secrets.
   - **Remediation:** Run `scripts/gcp-cloudshell-provision.sh` or execute the commands in Section 8 in Google Cloud Shell.
   - Once executed, re-running `gh workflow run deploy.yml -f traffic_percent='0' -f confirm_cutover='DEPLOY'` will pass preflight and deploy the canary revision to Cloud Run immediately.
2. **Interactive Razorpay Sandbox Checkout:**
   - Real-world end-to-end sandbox checkout via the Razorpay UI requires human OTP interaction in the browser iframe. The production smoke tests safely refuse to simulate or fabricate this interaction against live production endpoints.

---

## 18. Confirmation of Zero Live Payments

- **Test Mode Enforcement:** `RAZORPAY_MODE=test` is strictly enforced across application configuration, backend routes, frontend checkout, and GCP Cloud Run environment variables.
- **Credentials:** Only test-mode key identifiers (`rzp_test_*`) and test credentials are used.
- **Zero Real Money:** No live Razorpay API keys exist in the codebase, Secret Manager, or GitHub Secrets.
- **Live Payments Permitted:** **NONE (0)**. Real customer payments cannot be processed.

---

### Certification & System State
- **Git HEAD:** `cd7f210` on `main` (pushed to `origin/main`)
- **Active Production Service:** `https://epark-niyantran-iywg7jkdqa-el.a.run.app` (100% traffic on `epark-niyantran-00035-qul`, Neon PostgreSQL, healthy)
- **Rollback Revision:** `epark-niyantran-00028-qrp` (standing standby, 0% traffic)
- **Parking Bays:** 28/28 Vacant (0 Occupied)
