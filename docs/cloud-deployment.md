# Google Cloud Deployment & Infrastructure Guide

This guide details the steps to deploy **eParkNiyantran** to **Google Cloud Run** using **Cloud SQL for PostgreSQL**, **Secret Manager**, and **GitHub Actions** via **Workload Identity Federation (WIF)**.

---

## 1. Cloud Architecture Overview

```
[ Developer / Antigravity ]
            │
            ▼ (git push)
[ GitHub Repository: MeetAlshi147/epark-niyantran ]
            │
            ▼ (Triggers GitHub Actions)
[ GitHub Actions Runner ]
     ├── 1. Run Automated Test Suite (29 unit & integration tests)
     ├── 2. Authenticate to GCP via Workload Identity Federation (Keyless)
     ├── 3. Build & Tag Container Image (Docker)
     ├── 4. Push to Google Artifact Registry
     └── 5. Deploy Revision to Google Cloud Run
            │
            ▼
[ Google Cloud Run (eParkNiyantran Service) ]
     ├── Serves Single Page Dashboard (HTML/CSS/JS)
     ├── High-throughput REST API Layer
     ├── Connected to Cloud SQL for PostgreSQL (Connection Pool)
     ├── Secrets injected via Secret Manager
     └── Structured Logging into Google Cloud Logging
```

---

## 2. Google Cloud Setup Instructions (One-Time)

Replace `<PROJECT_ID>` with your Google Cloud Project ID (e.g., `epark-niyantran-gcp`). Preferred region: `asia-south1` (Mumbai).

### Step 2.1 — Enable Required Google Cloud APIs
```bash
gcloud services enable \
  run.googleapis.com \
  artifactregistry.googleapis.com \
  sqladmin.googleapis.com \
  secretmanager.googleapis.com \
  iamcredentials.googleapis.com \
  cloudscheduler.googleapis.com \
  --project="<PROJECT_ID>"
```

### Step 2.2 — Create Artifact Registry Docker Repository
```bash
gcloud artifacts repositories create epark-niyantran \
  --repository-format=docker \
  --location=asia-south1 \
  --description="Docker repository for eParkNiyantran container images" \
  --project="<PROJECT_ID>"
```

### Step 2.3 — Configure Workload Identity Federation (WIF)
Workload Identity Federation enables GitHub Actions to authenticate to Google Cloud without storing long-lived service account JSON keys.

1. **Create a Workload Identity Pool:**
   ```bash
   gcloud iam workload-identity-pools create "github-pool" \
     --project="<PROJECT_ID>" \
     --location="global" \
     --display-name="GitHub Actions Pool"
   ```

2. **Create a Workload Identity Provider for GitHub:**
   ```bash
   gcloud iam workload-identity-pools providers create-oidc "github-provider" \
     --project="<PROJECT_ID>" \
     --location="global" \
     --workload-identity-pool="github-pool" \
     --display-name="GitHub OIDC Provider" \
     --attribute-mapping="google.subject=assertion.sub,attribute.actor=assertion.actor,attribute.repository=assertion.repository,attribute.ref=assertion.ref" \
     --attribute-condition="attribute.repository == 'MeetAlshi147/epark-niyantran' && attribute.ref == 'refs/heads/main'" \
     --issuer-uri="https://token.actions.githubusercontent.com"
   ```

3. **Create the Deployment Service Account:**
   ```bash
   gcloud iam service-accounts create "github-deployer" \
     --display-name="GitHub Actions Cloud Run Deployer" \
     --project="<PROJECT_ID>"
   ```

4. **Grant Required IAM Roles to the Service Account:**
   ```bash
   # Cloud Run Admin
   gcloud projects add-iam-policy-binding "<PROJECT_ID>" \
     --member="serviceAccount:github-deployer@<PROJECT_ID>.iam.gserviceaccount.com" \
     --role="roles/run.admin"

   # Artifact Registry Writer
   gcloud projects add-iam-policy-binding "<PROJECT_ID>" \
     --member="serviceAccount:github-deployer@<PROJECT_ID>.iam.gserviceaccount.com" \
     --role="roles/artifactregistry.writer"

   # Service Account User (to act as Cloud Run runtime identity)
   gcloud projects add-iam-policy-binding "<PROJECT_ID>" \
     --member="serviceAccount:github-deployer@<PROJECT_ID>.iam.gserviceaccount.com" \
     --role="roles/iam.serviceAccountUser"
   ```

5. **Bind GitHub Repository to the Service Account:**
   ```bash
   gcloud iam service-accounts add-iam-policy-binding \
     "github-deployer@<PROJECT_ID>.iam.gserviceaccount.com" \
     --project="<PROJECT_ID>" \
     --role="roles/iam.workloadIdentityUser" \
     --member="principalSet://iam.googleapis.com/projects/<PROJECT_NUMBER>/locations/global/workloadIdentityPools/github-pool/attribute.repository/MeetAlshi147/epark-niyantran"
   ```

---

## 3. GitHub Repository Variables & Secrets

In your GitHub repository (**Settings $\rightarrow$ Secrets and variables $\rightarrow$ Actions**), configure:

### Variables & Secrets:
* `GCP_PROJECT_ID`: `epark-niyantran-2026`
* `GCP_PROJECT_NUMBER`: Your GCP project number
* `GCP_REGION`: `asia-south1`
* `GAR_REPOSITORY`: `epark-niyantran`
* `WIF_PROVIDER`: `projects/<PROJECT_NUMBER>/locations/global/workloadIdentityPools/github-actions-pool/providers/github-provider`
* `WIF_SERVICE_ACCOUNT`: `github-deployer@epark-niyantran-2026.iam.gserviceaccount.com`
* `CLOUD_RUN_SERVICE_NAME`: `epark-niyantran`

---

## 4. Cost Control & Free Tier Optimization

| Service | Tier / Sizing | Free Tier Coverage | Estimated Monthly Cost |
| :--- | :--- | :--- | :--- |
| **Cloud Run** | Min instances: `0`, Max: `5`, 512MB RAM, 1 vCPU | First 2 million requests / month are **FREE** | **\$0.00** (within free tier) |
| **Artifact Registry** | Standard Storage | First 0.5 GB / month is **FREE** | **\$0.05 - \$0.20** |
| **Cloud SQL (PostgreSQL)** | `db-f1-micro` (Single zone, 10 GB SSD, 7-day backup) | No free tier (starts at ~\$9-\$10/month) | **\$9.50/month** (only when created) |
| **Secret Manager** | Up to 6 secrets | 6 active versions free | **\$0.00** |
| **Cloud Scheduler** | 1 cron job (reminder sweep) | First 3 jobs per billing account are **FREE** | **\$0.00** |

> [!TIP]
> * **Zero Compute Idle Cost:** Cloud Run is configured with `min-instances=0`, so it scales to zero instances when idle, incurring \$0 compute cost during quiet hours.
> * **Bounded Connection Pool:** Default `DB_POOL_MAX=5` ensures that even at peak autoscale (5 instances), active PostgreSQL connections never exceed 25, safely conserving memory on the economical `db-f1-micro` instance.
> * **Single Zone Savings:** Selecting Single zone (Zonal) rather than Multi-zone High Availability halves the Cloud SQL cost from ~\$19/month to ~\$9.50/month.

---

## 5. Rollback Procedure

If a bad deployment occurs:

1. **Instant Rollback via Cloud Run Console / CLI:**
   ```bash
   # List available revisions
   gcloud run revisions list --service=epark-niyantran --region=asia-south1

   # Route 100% of traffic to the previous healthy revision immediately
   gcloud run services update-traffic epark-niyantran \
     --to-revisions=<PREVIOUS_HEALTHY_REVISION>=100 \
     --region=asia-south1
   ```
2. **Git Rollback:** Revert the commit on `main` and push; GitHub Actions will automatically redeploy the verified commit.
