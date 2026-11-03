# eParkNiyantran — Razorpay Test Mode Verification & Canary Debugging Report

**Date & Time:** 2026-11-03T20:36:00+05:30  
**GCP Project:** `epark-niyantran-2026`  
**GCP Region:** `asia-south1`  
**Cloud Run Service:** `epark-niyantran`  
**Canary URL (Isolated, 0% Traffic):** https://canary---epark-niyantran-iywg7jkdqa-el.a.run.app  
**Production URL (Live, 100% Traffic):** https://epark-niyantran-iywg7jkdqa-el.a.run.app  
**Active Canary Revision:** `epark-niyantran-00040-siv` (Tag: `canary`, 0% Traffic)  
**Production Revision (Untouched):** `epark-niyantran-00035-qul` (100% Traffic, Neon PostgreSQL)  
**Rollback Revision (Preserved):** `epark-niyantran-00028-qrp` (0% Traffic, SQLite WAL Engine)  
**Payment Operating Mode:** `RAZORPAY_MODE=test` (STRICTLY ENFORCED)

---

## 1. Executive Summary & Root Cause Analysis

During manual testing on the previous canary revision (`epark-niyantran-00039-joq`), clicking "Pay with Razorpay" caused the Razorpay checkout overlay to crash with:
`"Uh oh! Something went wrong ... Payment Failed"` and triggered a browser alert:
`"canary---epark-niyantran-iywg7jkdqa-el.a.run.app says: Oops! Something went wrong. Payment Failed"`.

### Exact Root Cause Breakdown

1. **Synthetic Order Fallback in Backend:**
   - In `integrations.js` (`createRazorpayOrder`), when the Razorpay Orders API call failed or encountered an error, the code silently caught/fell through and generated an in-memory synthetic mock order ID: `order_${crypto.randomBytes(8).toString('hex')}` with `success: true`.
   - In `server.js` (`POST /api/payments/razorpay/order`), this synthetic order was inserted into the database payments table (`ORDER-order_0da013c5f9420d2d`) and returned to the client as HTTP 200 with `"source": "Razorpay Sandbox / Test Engine"`.
   - The frontend received `orderId: "order_0da013c5f9420d2d"` and passed it to `new window.Razorpay(options).open()`.
   - When Razorpay's Checkout SDK iframe contacted `api.razorpay.com/v1/orders/order_0da013c5f9420d2d` under merchant `rzp_test_TvPYjzzqc3Ri37`, Razorpay's backend had no record of this mock order.
   - Razorpay's checkout iframe immediately crashed with `"Uh oh! Something went wrong"` and triggered the native browser alert `"Oops! Something went wrong. Payment Failed"`.

2. **Underlying Razorpay API Failure (HTTP 401 Unauthorized):**
   - Live probing of the newly hardened endpoint on Cloud Run revealed the exact upstream rejection from Razorpay Orders API:
     ```json
     {
       "success": false,
       "error": "Authentication failed",
       "errorCode": "BAD_REQUEST_ERROR",
       "status": 401,
       "endpoint": "/api/payments/razorpay/order",
       "correlationId": "req_1793718284029_3-8XDC"
     }
     ```
   - **Reason:** In GCP Secret Manager, `razorpay-test-key-secret:latest` (Version 2) contains a secret value that does not authenticate with Key ID `rzp_test_TvPYjzzqc3Ri37` on `api.razorpay.com`.
   - In addition, database `tariff_configs` rows previously merged over `DEFAULT_API_SETTINGS` in `loadApiSettingsFromDb()`, threatening to overwrite environment variables with stale database dummy credentials (`secret_SmartParkKey999` or masked strings `••••••••`).

3. **Absence of Frontend Diagnostic Visibility:**
   - The frontend previously had no structured diagnostic modal, only a generic toast and unhandled alert from the third-party SDK.

---

## 2. Fix Implemented

### A. Authoritative Credential Resolution (`integrations.js`)
- Implemented `getPaymentCredentials()` helper:
  - Strict priority: GCP Secret Manager environment variables (`RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`, `RAZORPAY_WEBHOOK_SECRET`, `RAZORPAY_MODE`) strictly override database configurations.
  - Automatically strips all leading/trailing whitespace, `\r`, and `\n` (`.trim()`).
  - Discards masked strings (`••••••••`).
  - Ensures `loadApiSettingsFromDb()` never overwrites active environment credentials with database rows.

### B. Fail-Closed Order Creation (`integrations.js` & `server.js`)
- In `createRazorpayOrder(sessionId, amountInRupees, plate)`:
  - If real Razorpay credentials are configured (`rzp_test_...`), calls `POST https://api.razorpay.com/v1/orders` with proper `User-Agent`.
  - **Eliminated synthetic order fallback**: If Razorpay API rejects (HTTP 401/400/500), it strictly returns `{ success: false, error: errMsg, errorCode: ..., httpStatus: res.status }`.
  - In `server.js`: Validates `order.success && order.orderId`. If failed, returns HTTP 400/502 with structured error details, status, endpoint, and correlation ID.

### C. Safe Frontend Payment Diagnostics (`public/index.html` & `public/app.js`)
- Added `#paymentDiagnosticModal` to `public/index.html`: Displays Endpoint, HTTP Status, Correlation ID, Diagnostic Detail, and Suggested Action.
- Updated `submitExitPayment` in `public/app.js`:
  - Validates `orderRes.ok && orderData.success`. If order creation fails, does NOT launch Razorpay checkout; instead displays structured error modal.
  - Checks `window.Razorpay` availability.
  - In `rzp.on('payment.failed')`: Captures error code, description, step, source, and metadata payment ID, surfacing them clearly in the diagnostic modal.

---

## 3. Git Repository & CI Pipeline Verification

- **Commit SHA:** `358bf19087505bce1bc27856dc8cb86428afacac` on `main`
- **Synchronized with:** `origin/main` at `https://github.com/MeetAlshi147/epark-niyantran`
- **CI Test Suite Run:**
  - **Workflow:** `eParkNiyantran CI/CD Pipeline` (`test.yml`)
  - **Run ID:** `41659057456`
  - **Status:** **SUCCESS (All Jobs Passed in 40s)**
  - Automated Node.js Tests: **141 / 141 PASSED** (including new `Scenario 25`)
  - Python Email Microservice Tests: **29 / 29 PASSED**
  - Cross-Revision & Operational Integrity Tests: **25 / 25 PASSED**
  - **Total Automated Tests:** **195 / 195 PASSED (100%)**

---

## 4. Deployed Cloud Run Canary Revision

- **Deployment Workflow:** `deploy.yml`
- **Run ID:** `41659234289`
- **Workflow Inputs:** `traffic_percent: '0'`, `confirm_cutover: 'DEPLOY'`
- **Newly Created Canary Revision:** `epark-niyantran-00040-siv`
- **Canary Tag:** `canary`
- **Canary URL:** `https://canary---epark-niyantran-iywg7jkdqa-el.a.run.app`
- **Traffic Allocation:** **0% (Isolated)**

### Active Revisions & Traffic Split

| Route / Identifier | Target Revision | Traffic % | Engine / Database | Status |
| :--- | :--- | :--- | :--- | :--- |
| **Live Production (Base URL)** | `epark-niyantran-00035-qul` | **100%** | Neon PostgreSQL (`neondb`) | **UNTOUCHED & SERVING 100% PRODUCTION** |
| **Isolated Canary (Tag `canary`)** | `epark-niyantran-00040-siv` | **0%** | Neon PostgreSQL (`neondb`) | **NEWLY DEPLOYED & ISOLATED (0% TRAFFIC)** |
| **Rollback Standby** | `epark-niyantran-00028-qrp` | **0%** | SQLite WAL Engine | **PRESERVED PERMANENT ROLLBACK** |

---

## 5. Live Canary Verification Results (`epark-niyantran-00040-siv`)

### A. Health Check (`GET /api/health`)
```json
{
  "status": "UP",
  "environment": "production",
  "database": {
    "status": "healthy",
    "latencyMs": 62,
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
      "keyId": "rzp_test_TvPYjzzqc3Ri37",
      "keySecret": "••••••••",
      "mode": "test"
    }
  }
}
```

### C. Live Order Creation Response (`POST /api/payments/razorpay/order`)
```json
{
  "success": false,
  "error": "Authentication failed",
  "errorCode": "BAD_REQUEST_ERROR",
  "status": 401,
  "endpoint": "/api/payments/razorpay/order",
  "correlationId": "req_1793718284029_3-8XDC"
}
```
*Confirmed: The endpoint fails closed cleanly, reports the authentic HTTP 401 error from Razorpay Orders API, and prevents launching a broken checkout modal.*

---

## 6. Action Required to Complete End-to-End Payment

Because `RAZORPAY_KEY_SECRET` in Secret Manager does not match `rzp_test_TvPYjzzqc3Ri37`, interactive Razorpay checkout has **NOT** succeeded yet.

To complete the genuine Razorpay transaction:

### Step 1: Update `razorpay-test-key-secret` in GCP Secret Manager
In **Google Cloud Shell** as project administrator:
```bash
PROJECT_ID="epark-niyantran-2026"

# Enter the genuine Razorpay Test Key Secret from https://dashboard.razorpay.com/app/keys
read -r -s -p "Enter matching Razorpay Test Key Secret: " RZP_SECRET
echo ""

echo -n "$RZP_SECRET" | gcloud secrets versions add razorpay-test-key-secret \
  --project="$PROJECT_ID" \
  --data-file=-

echo "✓ Added new version to razorpay-test-key-secret."
```

*(Also, if webhook verification is desired with a clean secret):*
```bash
openssl rand -hex 32 | tr -d '\n' | gcloud secrets versions add razorpay-test-webhook-secret \
  --project="$PROJECT_ID" \
  --data-file=-
```

### Step 2: Trigger Canary Deployment to Reload Secret
Cloud Run container instances cache mounted secret payloads at revision creation time. After adding the secret version:
```bash
gh workflow run deploy.yml -f traffic_percent='0' -f confirm_cutover='DEPLOY'
```

### Step 3: Complete Interactive Sandbox Browser Payment
1. Navigate to: `https://canary---epark-niyantran-iywg7jkdqa-el.a.run.app`
2. Log in as attendant.
3. Select active vehicle `UP32AH0001` (Session `SES-20261103-8XDC`).
4. Click **Pay with Razorpay**.
5. The Razorpay Test Mode checkout modal will open with the real order ID.
6. Select **Card** or **UPI** and complete sandbox payment (OTP `123456`).
7. Confirm signed exit pass is issued and bay `4W-01` is released.
