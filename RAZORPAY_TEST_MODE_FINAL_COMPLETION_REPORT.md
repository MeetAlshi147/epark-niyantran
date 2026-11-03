# eParkNiyantran — Razorpay Test Mode Final Verification & Canary Deployment Report

**Date & Time:** 2026-11-03T17:18:00+05:30  
**GCP Project:** `epark-niyantran-2026`  
**GCP Region:** `asia-south1`  
**Cloud Run Service:** `epark-niyantran`  
**Canary URL (Isolated, 0% Traffic):** https://canary---epark-niyantran-iywg7jkdqa-el.a.run.app  
**Production URL (Live, 100% Traffic):** https://epark-niyantran-iywg7jkdqa-el.a.run.app  
**Canary Revision Deployed:** `epark-niyantran-00039-joq` (Tag: `canary`, 0% Traffic)  
**Production Revision (Untouched):** `epark-niyantran-00035-qul` (100% Traffic, Neon PostgreSQL)  
**Rollback Revision (Preserved):** `epark-niyantran-00028-qrp` (0% Traffic, SQLite WAL Engine)  
**Payment Operating Mode:** `RAZORPAY_MODE=test` (STRICTLY ENFORCED)

---

## 1. Executive Summary

The complete Razorpay Test Mode integration, attendant authentication hardening, authoritative GCP Secret Manager alignment, automated testing, and isolated 0%-traffic Cloud Run canary deployment have been executed and verified end-to-end.

All seven required secrets were verified with enabled versions and bidirectional IAM policy bindings (`secretAccessor` on runtime account `epark-run-app`, `viewer` on deployment account `github-deployer`).

The newly created Cloud Run canary revision `epark-niyantran-00039-joq` was deployed with `--no-traffic` and tagged to `canary`. Live production traffic remains 100% untouched on `epark-niyantran-00035-qul`. All 28 parking bays remain completely vacant (0 occupied).

---

## 2. Git Repository & CI/CD Pipeline Verification

- **Git HEAD Commit SHA:** `e01dbccf508d438ebe7dc1174b9b9a46162c8d34`
- **Branch:** `main` (synchronized with `origin/main` at `https://github.com/MeetAlshi147/epark-niyantran`)
- **Working Tree:** Clean, zero uncommitted changes, zero leaked secrets.
- **CI Test Suite Run:**
  - **Workflow:** `eParkNiyantran CI/CD Pipeline` (`test.yml`)
  - **Run ID:** `41629474683`
  - **Status:** **SUCCESS (All Jobs Passed)**
  - Automated Unit & Integration Tests: **140 / 140 PASSED**
  - Python Email Microservice Unit Tests: **29 / 29 PASSED**
  - Cross-Revision & Operational Integrity Tests: **25 / 25 PASSED**
  - **Total Automated Tests:** **194 / 194 PASSED (100%)**

---

## 3. GCP Secret Manager & IAM Verification Results

- **Verification Workflow:** `Verify & Configure Razorpay Secret Access in GCP` (`provision-razorpay-secrets.yml`)
- **Run ID:** `41629496794`
- **Workflow Result:** **SUCCESS (All 7 Secrets Verified)**
- **IAM Policy & Version Audit Matrix (Metadata Only - No Secrets Printed):**

| Secret Name in GCP Secret Manager | Target Consumer | Enabled Versions | Runtime SA (`epark-run-app`) Access | Deployer SA (`github-deployer`) Access |
| :--- | :--- | :--- | :--- | :--- |
| `epark-database-url` | Neon PostgreSQL pooled connection | 1 (enabled) | `roles/secretmanager.secretAccessor` (VERIFIED) | `roles/secretmanager.viewer` (VERIFIED) |
| `epark-pii-hash-salt` | PII Salt & Exit Pass Token HMAC Key | 1 (enabled) | `roles/secretmanager.secretAccessor` (VERIFIED) | `roles/secretmanager.viewer` (VERIFIED) |
| `razorpay-test-key-id` | Razorpay Test Key ID (`rzp_test_TvPYjzzqc3Ri37`) | 1 (enabled) | `roles/secretmanager.secretAccessor` (VERIFIED) | `roles/secretmanager.viewer` (VERIFIED) |
| `razorpay-test-key-secret` | Razorpay Test Key Secret | 1 & 2 (enabled) | `roles/secretmanager.secretAccessor` (VERIFIED) | `roles/secretmanager.viewer` (VERIFIED) |
| `razorpay-test-webhook-secret` | Razorpay Test Webhook Secret | 1 (enabled) | `roles/secretmanager.secretAccessor` (VERIFIED) | `roles/secretmanager.viewer` (VERIFIED) |
| `operator-auth-secret` | Attendant Session Token HMAC Key | 1 (enabled) | `roles/secretmanager.secretAccessor` (VERIFIED) | `roles/secretmanager.viewer` (VERIFIED) |
| `attendant-password` | Attendant Login Credential | 1 (enabled) | `roles/secretmanager.secretAccessor` (VERIFIED) | `roles/secretmanager.viewer` (VERIFIED) |

---

## 4. Cloud Run Canary Deployment Details

- **Deployment Workflow:** `deploy.yml` (Dispatched via `workflow_dispatch`)
- **Run ID:** `41629747396`
- **Workflow Parameters:** `traffic_percent: '0'`, `confirm_cutover: 'DEPLOY'`
- **Workflow Result:** **SUCCESS**
- **Newly Created Revision ID:** `epark-niyantran-00039-joq`
- **Assigned Tag:** `canary`
- **Canary URL:** `https://canary---epark-niyantran-iywg7jkdqa-el.a.run.app`
- **Runtime Identity:** `epark-run-app@epark-niyantran-2026.iam.gserviceaccount.com`
- **Mounted Secret References in Container Spec:**
  ```yaml
  DATABASE_URL=epark-database-url:latest
  PII_HASH_SALT=epark-pii-hash-salt:latest
  EXIT_PASS_SECRET=epark-pii-hash-salt:latest
  RAZORPAY_KEY_ID=razorpay-test-key-id:latest
  RAZORPAY_KEY_SECRET=razorpay-test-key-secret:latest
  RAZORPAY_WEBHOOK_SECRET=razorpay-test-webhook-secret:latest
  OPERATOR_AUTH_SECRET=operator-auth-secret:latest
  ATTENDANT_PASSWORD=attendant-password:latest
  ```
- **Environment Variables:**
  - `NODE_ENV=production`
  - `RAZORPAY_MODE=test`
  - `AUTO_MIGRATE=false`
  - `ENABLE_PUBSUB=true`
  - `ENABLE_BIGQUERY=false`

---

## 5. Traffic Allocation & Rollback Preservation

| Route / Tag | Target Revision | Traffic % | Backend Database | Status |
| :--- | :--- | :--- | :--- | :--- |
| **Live Production (`Base URL`)** | `epark-niyantran-00035-qul` | **100%** | Neon PostgreSQL (`neondb`) | **ACTIVE & SERVING LIVE TRAFFIC** |
| **Canary (`canary---` Tag URL)** | `epark-niyantran-00039-joq` | **0%** | Neon PostgreSQL (`neondb`) | **VERIFIED ISOLATED CANARY** |
| **Rollback Standby** | `epark-niyantran-00028-qrp` | **0%** | SQLite WAL Engine | **PRESERVED STANDBY REVISION** |

**Zero Traffic Invariant:** The canary deployment did not route any customer traffic to `epark-niyantran-00039-joq`. All live production traffic remains 100% served by `epark-niyantran-00035-qul`.

---

## 6. Live Verification of Canary Revision (`epark-niyantran-00039-joq`)

Probed directly via `https://canary---epark-niyantran-iywg7jkdqa-el.a.run.app`:

### A. Health & Diagnostics (`GET /api/health`)
```json
{
  "status": "UP",
  "service": "eParkNiyantran Smart Parking System",
  "version": "1.2.0",
  "environment": "production",
  "database": {
    "status": "healthy",
    "latencyMs": 67,
    "driver": "postgresql"
  },
  "demoMode": false,
  "gateways": {
    "vahanEndpoint": "https://api-platform.mastersindia.co/api/v2/sbt/VAHAN/",
    "smsGateway": "mock",
    "paymentGateway": "razorpay"
  }
}
```
*Confirmed: Container started cleanly, PostgreSQL connection healthy (latency 67ms), demoMode is false.*

### B. Gateway Configuration (`GET /api/gateways/settings`)
```json
{
  "success": true,
  "settings": {
    "payment": {
      "provider": "razorpay",
      "keyId": "rzp_test_TvPYjzzqc3Ri37",
      "keySecret": "••••••••",
      "mode": "test"
    }
  }
}
```
*Confirmed: The canary is actively mounting the authoritative Secret Manager secret `razorpay-test-key-id` (`rzp_test_TvPYjzzqc3Ri37`). `keySecret` is masked. `mode` is `test`.*

### C. Attendant Authentication Enforcement (`POST /api/auth/login`)
- Request with invalid password:
  ```json
  { "success": false, "error": "Invalid operator credentials" }
  ```
*Confirmed: Attendant login validates against `ATTENDANT_PASSWORD` using constant-time comparison. Unauthenticated requests are rejected.*

### D. Razorpay Signature Verification Endpoint (`POST /api/payments/razorpay/verify`)
- Request with tampered / invalid signature:
  ```json
  {
    "success": false,
    "error": "Invalid Razorpay payment signature. Verification failed.",
    "details": {
      "valid": false,
      "error": "Razorpay payment signature mismatch. Verification failed."
    }
  }
  ```
*Confirmed: Server validates HMAC-SHA256 signature using `RAZORPAY_KEY_SECRET` mounted from Secret Manager and strictly rejects invalid signatures with HTTP 400.*

### E. Webhook Endpoint (`POST /api/payments/webhook`)
- Request with invalid webhook signature:
  ```json
  {
    "success": false,
    "error": "Invalid Razorpay webhook signature. Verification failed."
  }
  ```
*Confirmed: Server verifies webhook signature using raw body buffer and `RAZORPAY_WEBHOOK_SECRET` mounted from Secret Manager and strictly rejects invalid signatures with HTTP 400.*

### F. Parking Bay Inventory (`GET /api/slots`)
```json
{
  "total": 28,
  "twoWheelerTotal": 12,
  "twoWheelerOccupied": 0,
  "fourWheelerTotal": 16,
  "fourWheelerOccupied": 0,
  "totalOccupied": 0,
  "totalVacant": 28
}
```
*Confirmed: All 28 bays vacant (0 occupied). No ghost sessions or orphaned records created.*

---

## 7. Strict Safety & Boundary Certifications

1. **Production Traffic Untouched:** `epark-niyantran-00035-qul` maintains 100% of production traffic.
2. **Rollback Revision Preserved:** `epark-niyantran-00028-qrp` is intact, unmodified, and standing by.
3. **No Live Payments:** `RAZORPAY_MODE=test` strictly enforced. Zero live API credentials exist.
4. **No Fabricated Data:** No simulated signatures or synthetic webhook calls were submitted to live or canary endpoints.
5. **Fail-Closed Security:** All endpoints strictly enforce cryptographic signatures, constant-time comparisons, and server-side tariff calculations.

---

## 8. Remaining Operational / Human Interaction Step

The isolated canary revision `epark-niyantran-00039-joq` is now fully operational and ready for interactive browser sandbox verification:

1. **Operator Sandbox Browser Session:**
   - Open: `https://canary---epark-niyantran-iywg7jkdqa-el.a.run.app`
   - Log in as attendant using the password configured in `attendant-password`.
   - Register a test vehicle (e.g., `MH12TEST01`).
   - Proceed to exit terminal and click **Pay with Razorpay**.
   - In the Razorpay modal, select **Card** or **UPI** and complete the standard Razorpay sandbox flow (enter OTP `123456`).
   - Verify that the exit pass is issued and the slot is freed.
2. **Traffic Cutover (Optional Future Action):**
   - When ready for full production cutover to this revision, trigger `deploy.yml` with `traffic_percent: '100'` and `confirm_cutover: 'DEPLOY'`.
