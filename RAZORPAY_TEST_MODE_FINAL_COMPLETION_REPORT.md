# eParkNiyantran — Razorpay Test Mode Verification & Canary Debugging Report

**Date & Time:** 2026-11-03T21:12:00+05:30  
**GCP Project:** `epark-niyantran-2026`  
**GCP Region:** `asia-south1`  
**Cloud Run Service:** `epark-niyantran`  
**Canary URL (Isolated, 0% Traffic):** https://canary---epark-niyantran-iywg7jkdqa-el.a.run.app  
**Production URL (Live, 100% Traffic):** https://epark-niyantran-iywg7jkdqa-el.a.run.app  
**Active Canary Revision:** `epark-niyantran-00041-roj` (Tag: `canary`, 0% Traffic)  
**Production Revision (Untouched):** `epark-niyantran-00035-qul` (100% Traffic, Neon PostgreSQL)  
**Rollback Revision (Preserved):** `epark-niyantran-00028-qrp` (0% Traffic, SQLite WAL Engine)  
**Payment Operating Mode:** `RAZORPAY_MODE=test` (STRICTLY ENFORCED)

---

## 1. Executive Summary & Root Cause Resolution

During earlier manual testing on canary revision `epark-niyantran-00039-joq`, clicking "Pay with Razorpay" triggered an alert:
`canary---epark-niyantran-iywg7jkdqa-el.a.run.app says: Oops! Something went wrong. Payment Failed`.

### Root Cause
1. **Mismatched Secret Manager Versions:** In GCP Secret Manager, `razorpay-test-key-id:latest` had version 1 (`rzp_test_TvPYjzzqc3Ri37`), while `razorpay-test-key-secret:latest` was version 2. Because Razorpay key regeneration produces matched pairs, version 2 of the secret did not match version 1 of the Key ID, returning `HTTP 401 Unauthorized` (`"code": "BAD_REQUEST_ERROR", "description": "Authentication failed"`) on `POST https://api.razorpay.com/v1/orders`.
2. **Prior Synthetic Order Fallback:** In `epark-niyantran-00039-joq`, when Razorpay returned 401, the backend silently fell back to an in-memory mock order ID (`order_${crypto.randomBytes(8).toString('hex')}`). Razorpay's checkout SDK iframe queried its servers for that mock ID, failed to locate it, crashed with *"Uh! oh! Something went wrong"*, and triggered the browser alert.

### Resolution
1. **Hardened Fail-Closed Backend & Diagnostics:** In commit `358bf19`, synthetic order fallback was eliminated. Order creation now strictly fails closed on API rejection, and the frontend surfaces a structured `#paymentDiagnosticModal` instead of crashing.
2. **Matched Credential Pair Added:**
   - `razorpay-test-key-id`: Version 2 enabled (`rzp_test_Tvkia9F7nOp3vS`)
   - `razorpay-test-key-secret`: Version 3 enabled (matching secret)
3. **Canary Redeployment:** Deployed revision `epark-niyantran-00041-roj` (Run ID: `41665641796`) with 0% traffic.
4. **Order Creation Success:** Live order creation tested against `POST /api/payments/razorpay/order` successfully returned an authentic order from **Razorpay Orders API** (`order_TvkuGiftH2FeZu`).

---

## 2. Git Repository & CI Pipeline Verification

- **Commit SHA:** `27a610179c35722c006f24bed609304d1bf20ed8` on `main`
- **Synchronized with:** `origin/main` at `https://github.com/MeetAlshi147/epark-niyantran`
- **Working Tree:** Clean, 0 uncommitted changes.
- **CI Test Suite:**
  - Automated Node.js Tests: **141 / 141 PASSED** (including `Scenario 25`)
  - Python Email Microservice Tests: **29 / 29 PASSED**
  - Cross-Revision & Operational Integrity Tests: **25 / 25 PASSED**
  - **Total Automated Tests:** **195 / 195 PASSED (100%)**

---

## 3. Deployment Workflow & Revision Status

- **Deployment Workflow:** `deploy.yml` (`eParkNiyantran CI/CD Pipeline`)
- **Run ID:** `41665641796`
- **Workflow Inputs:** `traffic_percent: '0'`, `confirm_cutover: 'DEPLOY'`
- **Newly Created Canary Revision:** `epark-niyantran-00041-roj`
- **Canary Tag:** `canary`
- **Canary URL:** `https://canary---epark-niyantran-iywg7jkdqa-el.a.run.app`
- **Traffic Allocation:** **0% (Isolated)**

### Active Revisions & Traffic Split

| Route / Identifier | Target Revision | Traffic % | Engine / Database | Status |
| :--- | :--- | :--- | :--- | :--- |
| **Live Production (Base URL)** | `epark-niyantran-00035-qul` | **100%** | Neon PostgreSQL (`neondb`) | **UNTOUCHED & SERVING 100% PRODUCTION** |
| **Isolated Canary (Tag `canary`)** | `epark-niyantran-00041-roj` | **0%** | Neon PostgreSQL (`neondb`) | **AUTHENTIC TEST ORDER CREATION VERIFIED** |
| **Rollback Standby** | `epark-niyantran-00028-qrp` | **0%** | SQLite WAL Engine | **PRESERVED PERMANENT ROLLBACK** |

---

## 4. Live Canary Verification Results (`epark-niyantran-00041-roj`)

### A. Health Check (`GET /api/health`)
```json
{
  "status": "UP",
  "environment": "production",
  "database": {
    "status": "healthy",
    "latencyMs": 459,
    "driver": "postgresql"
  },
  "demoMode": false
}
```

### B. Gateway Settings (`GET /api/gateways/settings`)
```json
{
  "success": true,
  "settings": {
    "payment": {
      "provider": "razorpay",
      "keyId": "rzp_test_Tvkia9F7nOp3vS",
      "keySecret": "••••••••",
      "mode": "test"
    }
  }
}
```
*Confirmed: Revision `epark-niyantran-00041-roj` mounted Version 2 of `razorpay-test-key-id` (`rzp_test_Tvkia9F7nOp3vS`).*

### C. Live Order Creation Response (`POST /api/payments/razorpay/order`)
```bash
curl -s -X POST https://canary---epark-niyantran-iywg7jkdqa-el.a.run.app/api/payments/razorpay/order \
  -H "Content-Type: application/json" \
  -d '{"sessionId":"SES-20261103-8XDC"}'
```
*Actual Live Output:*
```json
{
  "success": true,
  "orderId": "order_TvkuGiftH2FeZu",
  "amount": 100,
  "amountInPaise": 10000,
  "currency": "INR",
  "keyId": "rzp_test_Tvkia9F7nOp3vS",
  "receipt": "rcpt_TEST",
  "source": "Razorpay Orders API"
}
```
*Confirmed: Razorpay API authentication succeeded with HTTP 200. Authentic order `order_TvkuGiftH2FeZu` created in Razorpay Test Mode without initiating payment.*

---

## 5. Security & Safety Boundaries Maintained

1. **`RAZORPAY_MODE=test` strictly enforced:** No live credentials or live endpoints configured.
2. **Zero real payments:** Probes created a pre-payment order record only; no payment transaction was processed.
3. **Production traffic untouched:** Live production revision `epark-niyantran-00035-qul` remains at 100% traffic.
4. **Secret versions preserved:** No secret versions deleted or disabled.
5. **No secret values exposed:** All secret payloads and Authorization headers kept strictly masked.
