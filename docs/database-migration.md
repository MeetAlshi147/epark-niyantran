# Database Migration & Disaster Recovery Strategy

This document describes the schema architecture, migration procedures from local SQLite to **Cloud SQL for PostgreSQL**, and disaster recovery strategies for **eParkNiyantran**.

---

## 1. Schema Architecture & Entities

The application stores entities across 8 relational tables:

1. **`vehicles`**: Vehicle registry storing plate numbers, category (`2W`/`4W`), owner name, phone, make/model, RTO status, ban state, and outstanding fine balances.
2. **`slots`**: Parking grid layout (12 bays in Zone A for Two-Wheelers, 16 bays in Zone B for Four-Wheelers) with ESP32 node identifiers and real-time occupancy status.
3. **`sessions`**: Core operational entity tracking parking entry/exit timestamps, allocated slot, duration, calculated tariff slabs, 10% agency fee split, and payment status (`ACTIVE`, `PENDING_PAYMENT`, `COMPLETED`, `OVERDUE`, `TOWED`).
4. **`evidence`**: High-resolution entry/exit license plate photos, OCR normalized strings, and operator verification audits.
5. **`payments`**: Digital payment records, transaction references, Razorpay order IDs, payment method (`UPI_QR`, `CARD`, `NETBANKING`), and cryptographic verification hashes.
6. **`notifications`**: DLT-compliant SMS audit trail, delivery statuses (`QUEUED`, `SENT`, `FAILED`), template IDs, and retry counters.
7. **`audit_events`**: Immutable audit logs capturing every manual override, tariff adjustment, sensor state change, or enforcement action with operator IDs.
8. **`tariff_configs`**: JSON-encoded dynamic tariff tables and external gateway settings.

---

## 2. Versioned Migration Files

All database schema evolutions are version-controlled in the `migrations/` directory:
* `migrations/001_initial_schema.sql`: Contains full table definitions, foreign keys, default values, and high-concurrency indexes for PostgreSQL 14+.

---

## 3. Provisioning Cloud SQL for PostgreSQL (When Approved)

When you are ready to provision the managed database on Google Cloud:

```bash
# 1. Create a minimal, economical Cloud SQL PostgreSQL instance
gcloud sql instances create epark-postgres-db \
  --database-version=POSTGRES_16 \
  --tier=db-f1-micro \
  --region=asia-south1 \
  --root-password="<STRONG_POSTGRES_PASSWORD>" \
  --storage-type=SSD \
  --storage-size=10GB \
  --storage-auto-increase \
  --project="<PROJECT_ID>"

# 2. Create the production database
gcloud sql databases create epark_parking \
  --instance=epark-postgres-db \
  --project="<PROJECT_ID>"

# 3. Create an application user
gcloud sql users create epark_user \
  --instance=epark-postgres-db \
  --password="<STRONG_APP_PASSWORD>" \
  --project="<PROJECT_ID>"
```

---

## 4. Applying Schema Migrations

Connect to the PostgreSQL instance using Cloud SQL Auth Proxy or `psql` and apply the schema:

```bash
psql "postgres://epark_user:<PASSWORD>@<HOST>:5432/epark_parking" \
  -f migrations/001_initial_schema.sql
```

When Cloud Run starts with `DATABASE_URL` configured, `database.js` will also automatically detect and verify that all tables and indexes exist.

---

## 5. Data Privacy & Zero-Data-Transfer Policy

> [!IMPORTANT]
> **Never copy local SQLite data into Cloud SQL automatically.**
> The local `data/smart_parking.db` database contains mock citizen profiles and local test records. 
> Cloud SQL must start with a clean production schema containing only the 28 physical parking slots and standard tariff configuration.

---

## 6. Backup & Disaster Recovery Strategy

1. **Automated Cloud SQL Backups:**
   Cloud SQL provides automated daily backups and 7-day point-in-time recovery (PITR) with binary write-ahead logs.
2. **On-Demand Logical Backups (JSON / SQL):**
   * The application provides a secured administrative endpoint:
     `GET /api/export` (protected by `ADMIN_API_KEY`)
     which downloads an encrypted, complete snapshot of all parking sessions, payments, and audit events.
3. **Emergency Recovery:**
   If a Cloud SQL outage occurs, the application can instantly fall back to local or containerized storage by unsetting `DATABASE_URL`, allowing gate operations to proceed without blocking vehicle entry or exit.
