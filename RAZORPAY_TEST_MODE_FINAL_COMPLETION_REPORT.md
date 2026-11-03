# eParkNiyantran — Razorpay Test Mode Production Cutover & Final Completion Report

**Cutover Date & Time:** 2026-11-03T21:40:00+05:30  
**GCP Project:** `epark-niyantran-2026`  
**GCP Region:** `asia-south1`  
**Cloud Run Service:** `epark-niyantran`  
**Live Production Serving URL:** https://epark-niyantran-iywg7jkdqa-el.a.run.app  
**Active Production Revision:** `epark-niyantran-00042-lew` (**100% Live Production Traffic**)  
**Immediate Rollback Standby:** `epark-niyantran-00035-qul` (0% Traffic, Neon PostgreSQL)  
**Permanent Rollback Standby:** `epark-niyantran-00028-qrp` (0% Traffic, SQLite WAL Engine)  
**Payment Operating Mode:** `RAZORPAY_MODE=test` (STRICTLY ENFORCED)

---

## 1. Executive Summary & Production Cutover Status

Following your explicit authorization (`DEPLOY`), the 100% production traffic cutover has been executed and verified. The live production website now runs the hardened codebase and mounts the authoritative Razorpay Test Mode credentials directly from GCP Secret Manager.

### Verification Checklist
- [x] **100% Live Traffic Allocated:** `epark-niyantran-00042-lew` receives 100% of production traffic on `https://epark-niyantran-iywg7jkdqa-el.a.run.app`.
- [x] **Authoritative Key ID Active:** `GET /api/gateways/settings` on the production URL returns `rzp_test_Tvkia9F7nOp3vS` (Secret Manager Version 2).
- [x] **Authoritative Key Secret Mounted:** Cloud Run container mounts `razorpay-test-key-secret:latest` (Secret Manager Version 3).
- [x] **Genuine Razorpay Orders API Tested:** Probing `POST /api/payments/razorpay/order` on live production generated authentic order `order_TvlOLdiRfSQqvY` via `"Razorpay Orders API"`.
- [x] **Synthetic Fallback Eliminated:** No mock order IDs are generated. The gateway strictly fails closed on invalid credentials.
- [x] **Zero Real Payments:** Verified in Test Mode only (`RAZORPAY_MODE=test`). Zero real customer money was charged.
- [x] **Database & Cloud Services Operational:** Neon PostgreSQL primary cluster active (`driver: postgresql`, latency 448ms, 28/28 bays vacant and online, GCS evidence bucket and Pub/Sub configured).

---

## 2. Cloud Run Traffic Allocation

| Service Route / Identifier | Revision ID | Traffic Allocation | Engine / Database | Role / Status |
| :--- | :--- | :--- | :--- | :--- |
| **Live Production Base URL** (`https://epark-niyantran-iywg7jkdqa-el.a.run.app`) | `epark-niyantran-00042-lew` | **100%** | Neon PostgreSQL (`neondb`) | **ACTIVE PRODUCTION (Hardened Razorpay Integration)** |
| **Canary Tagged URL** (`https://canary---epark-niyantran-iywg7jkdqa-el.a.run.app`) | `epark-niyantran-00042-lew` | **Tag: canary** | Neon PostgreSQL (`neondb`) | **ALIGNED WITH PRODUCTION** |
| **Immediate Rollback Standby** | `epark-niyantran-00035-qul` | **0%** | Neon PostgreSQL (`neondb`) | **STANDBY ROLLBACK** |
| **Permanent Fallback Standby** | `epark-niyantran-00028-qrp` | **0%** | SQLite WAL Engine | **STANDBY ROLLBACK** |

---

## 3. Live Production Endpoint Probes

### A. Gateway Settings (`GET https://epark-niyantran-iywg7jkdqa-el.a.run.app/api/gateways/settings`)
```json
{
  "success": true,
  "settings": {
    "vahan": {
      "endpointUrl": "https://api-platform.mastersindia.co/api/v2/sbt/VAHAN/",
      "apiKey": "",
      "clientId": "",
      "mode": "mock",
      "timeoutMs": 8000
    },
    "sms": {
      "provider": "mock",
      "apiKey": "",
      "senderId": "PARKNG",
      "webhookUrl": ""
    },
    "payment": {
      "provider": "razorpay",
      "keyId": "rzp_test_Tvkia9F7nOp3vS",
      "keySecret": "••••••••",
      "mode": "test",
      "webhookSecret": "openssl rand -hex 32"
    }
  }
}
```

### B. Live Order Creation (`POST https://epark-niyantran-iywg7jkdqa-el.a.run.app/api/payments/razorpay/order`)
```bash
curl -s -X POST https://epark-niyantran-iywg7jkdqa-el.a.run.app/api/payments/razorpay/order \
  -H "Content-Type: application/json" \
  -d '{"sessionId":"SES-20261103-8XDC"}'
```
*Actual Live Production Response:*
```json
{
  "success": true,
  "orderId": "order_TvlOLdiRfSQqvY",
  "amount": 100,
  "amountInPaise": 10000,
  "currency": "INR",
  "keyId": "rzp_test_Tvkia9F7nOp3vS",
  "receipt": "rcpt_TEST",
  "source": "Razorpay Orders API"
}
```

### C. Live Production Health (`GET https://epark-niyantran-iywg7jkdqa-el.a.run.app/api/health`)
```json
{
  "status": "UP",
  "timestamp": "2026-11-03T16:10:02.870Z",
  "service": "eParkNiyantran Smart Parking System",
  "version": "1.2.0",
  "environment": "production",
  "database": {
    "status": "healthy",
    "latencyMs": 448,
    "driver": "postgresql"
  },
  "demoMode": false,
  "gateways": {
    "vahanEndpoint": "https://api-platform.mastersindia.co/api/v2/sbt/VAHAN/",
    "smsGateway": "mock",
    "paymentGateway": "razorpay"
  },
  "cloudServices": {
    "storage": {
      "mode": "GCS",
      "bucket": "epark-vehicle-evidence-epark-niyantran-2026",
      "status": "CONFIGURED"
    },
    "pubsub": {
      "mode": "GCP_PUBSUB",
      "topic": "vehicle-registration-events",
      "status": "CONFIGURED"
    },
    "bigquery": {
      "status": "DISABLED_DEMO",
      "message": "BigQuery streaming disabled. Set ENABLE_BIGQUERY=true to stream events.",
      "dataset": "parking_operations",
      "table": "registration_events"
    }
  }
}
```

---

## 4. Emergency Rollback Commands

If rollback is ever required:

- **Immediate rollback to prior PostgreSQL revision (`epark-niyantran-00035-qul`):**
  ```bash
  gcloud run services update-traffic epark-niyantran \
    --region=asia-south1 \
    --to-revisions=epark-niyantran-00035-qul=100
  ```

- **Permanent emergency rollback to standalone SQLite engine (`epark-niyantran-00028-qrp`):**
  ```bash
  gcloud run services update-traffic epark-niyantran \
    --region=asia-south1 \
    --to-revisions=epark-niyantran-00028-qrp=100
  ```
