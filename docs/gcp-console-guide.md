# Google Cloud Console (GUI) Step-by-Step Setup Guide

This guide provides exact, click-by-click instructions for configuring Google Cloud through the **Google Cloud Console graphical user interface** (no Cloud Shell or terminal commands required).

---

## 📋 Project Summary
* **Project Name:** `eParkNiyantran`
* **Project ID:** `epark-niyantran-2026`
* **Preferred Region:** `asia-south1 (Mumbai)`
* **GitHub Repository:** `https://github.com/MeetAlshi147/epark-niyantran`

---

## Step 1: Enable Required Google Cloud APIs

1. Open the [Google Cloud Console](https://console.cloud.google.com/) and make sure **eParkNiyantran** (`epark-niyantran-2026`) is selected in the top project selector dropdown.
2. In the left navigation menu (☰), navigate to **APIs & Services** $\rightarrow$ **Library**.
3. In the search box, search for each of the following APIs, click on the result, and click **Enable**:
   * **Cloud Run Admin API** *(Enables serverless container hosting)*
   * **Artifact Registry API** *(Enables private Docker image storage)*
   * **Cloud SQL Admin API** *(Enables managed PostgreSQL database access)*
   * **Secret Manager API** *(Enables secure encrypted storage of API keys)*
   * **IAM Service Account Credentials API** *(Enables keyless Workload Identity Federation)*
   * **Cloud Scheduler API** *(Enables automated 5-minute parking reminder sweeps)*

> [!NOTE]
> Enabling APIs is free. You are only billed when active resources consume billable units.

---

## Step 2: Create Artifact Registry Docker Repository

**Purpose:** Stores your production container images built by GitHub Actions.  
**Cost:** First 0.5 GB/month is free; thereafter ~\$0.10/GB/month (fractions of a cent for this project).

1. In the navigation menu (☰), go to **Artifact Registry** $\rightarrow$ **Repositories**.
2. Click **+ CREATE REPOSITORY** at the top.
3. Configure the fields:
   * **Name:** `epark-niyantran`
   * **Format:** Select **Docker**
   * **Mode:** Select **Standard**
   * **Location type:** Select **Region**
   * **Region:** Select **asia-south1 (Mumbai)**
   * **Encryption:** Keep **Google-managed encryption key**
4. Click **CREATE**. (Note: If you have already created `epark-niyantran`, verify it shows under Repositories).

---

## Step 3: Create Service Account & Assign Roles

**Purpose:** Gives GitHub Actions permissions to build containers, push to Artifact Registry, and deploy to Cloud Run without having access to the rest of your Google Cloud account.  
**Cost:** Free.

1. In the navigation menu (☰), go to **IAM & Admin** $\rightarrow$ **Service Accounts**.
2. Click **+ CREATE SERVICE ACCOUNT** at the top.
3. **Step 1 (Service account details):**
   * **Service account name:** `github-deployer`
   * **Service account ID:** automatically becomes `github-deployer`
   * **Description:** `Automated deployment account for GitHub Actions`
   * Click **CREATE AND CONTINUE**.
4. **Step 2 (Grant this service account access to project):**
   * In the **Select a role** dropdown, add the following three roles one by one:
     1. Search for and select **Cloud Run Admin** (`roles/run.admin`)
     2. Click **+ ADD ANOTHER ROLE**, search for and select **Artifact Registry Writer** (`roles/artifactregistry.writer`)
     3. Click **+ ADD ANOTHER ROLE**, search for and select **Service Account User** (`roles/iam.serviceAccountUser`)
5. Click **CONTINUE**, then click **DONE**.

---

## Step 4: Configure Workload Identity Federation (WIF)

**Purpose:** Allows GitHub Actions to exchange a temporary GitHub token for a Google Cloud authentication token. **No long-lived private keys are ever downloaded or stored.**  
**Cost:** Free.

1. In the navigation menu (☰), go to **IAM & Admin** $\rightarrow$ **Workload Identity Federation**.
2. Click **+ CREATE POOL**.
3. **Pool details:**
   * **Name:** `github-pool`
   * **Description:** `Workload identity pool for GitHub Actions CI/CD`
   * Click **CONTINUE**.
4. **Add a provider to pool:**
   * **Select a provider:** Choose **OpenID Connect (OIDC)**
   * **Provider name:** `github-provider`
   * **Issuer (URL):** `https://token.actions.githubusercontent.com`
   * **Audience:** Select **Default audience**
   * Click **CONTINUE**.
5. **Configure provider attributes:**
   * In the attribute mapping table, ensure these rows exist:
     * `google.subject` $\rightarrow$ `assertion.sub`
     * `attribute.actor` $\rightarrow$ `assertion.actor`
     * `attribute.repository` $\rightarrow$ `assertion.repository`
     * `attribute.ref` $\rightarrow$ `assertion.ref`
   * Under **Attribute condition**, add:
     ```text
     attribute.repository == "MeetAlshi147/epark-niyantran" && attribute.ref == "refs/heads/main"
     ```
     *(This ensures ONLY the main branch of your repository MeetAlshi147/epark-niyantran can authenticate, blocking all other repositories and branches).*
6. Click **SAVE**.
7. **Grant Access to the Service Account:**
   * Click on `github-pool`.
   * Click **GRANT ACCESS** at the top.
   * **Service account:** Select `github-deployer@epark-niyantran-2026.iam.gserviceaccount.com`.
   * Under **Attribute name**, select `repository`.
   * Under **Attribute value**, enter: `MeetAlshi147/epark-niyantran`.
   * Click **SAVE**.
8. A popup will show the **Client configuration details**. Copy the **Provider Resource Name** (it looks like `projects/123456789/locations/global/workloadIdentityPools/github-pool/providers/github-provider`).

---

## Step 5: Configure GitHub Repository Secrets & Variables

1. Open your GitHub repository in your browser:  
   [https://github.com/MeetAlshi147/epark-niyantran](https://github.com/MeetAlshi147/epark-niyantran)
2. Click **Settings** (top tab) $\rightarrow$ in the left sidebar click **Secrets and variables** $\rightarrow$ **Actions**.
3. Under the **Variables** tab (or Secrets tab), set the variables:
   * `GCP_PROJECT_ID`: `epark-niyantran-2026`
   * `GCP_PROJECT_NUMBER`: `(Your numeric GCP project number from the Console Dashboard)`
   * `GCP_REGION`: `asia-south1`
   * `GAR_REPOSITORY`: `epark-niyantran`
   * `WIF_PROVIDER`: `(The Provider Resource Name from Workload Identity Federation)`
   * `WIF_SERVICE_ACCOUNT`: `github-deployer@epark-niyantran-2026.iam.gserviceaccount.com`
   * `CLOUD_RUN_SERVICE_NAME`: `epark-niyantran`

---

## Step 6: Create Secrets in Secret Manager

**Purpose:** Securely injects gateway API tokens and keys into the Cloud Run container at runtime.  
**Cost:** Up to 6 active secret versions are permanently free.

1. In the Google Cloud navigation menu (☰), go to **Security** $\rightarrow$ **Secret Manager**.
2. Click **+ CREATE SECRET** for each secret:
   * **`ADMIN_API_KEY`**: Enter a strong random secret phrase (used to authenticate admin endpoints).
   * **`RAZORPAY_KEY_ID`**: Your Razorpay Test Key ID (`rzp_test_...`).
   * **`RAZORPAY_KEY_SECRET`**: Your Razorpay Key Secret.
   * **`SMS_API_KEY`**: Your SMS provider API key (or leave empty if using mock).
3. Under **Replication policy**, leave **Automatic**. Click **CREATE SECRET**.

---

## Step 7: Cloud SQL for PostgreSQL (Lowest-Cost Production Configuration)

> [!CAUTION]
> **Charges Apply:** Cloud SQL PostgreSQL is a managed database instance that costs approximately **\$9.50/month** for the smallest `db-f1-micro` shared tier.
> **Do not create this step until you are ready to incur cloud database charges.**
> Your application will happily run with local SQLite until you choose to connect Cloud SQL.

### 7.1 — Create Economical Single-Zone Instance
1. In the navigation menu (☰), go to **Databases** $\rightarrow$ **SQL**.
2. Click **+ CREATE INSTANCE** $\rightarrow$ click **Choose PostgreSQL**.
3. Configure the primary fields:
   * **Instance ID:** `epark-postgres-db`
   * **Password:** Enter a strong master password (save this securely).
   * **Database version:** Select **PostgreSQL 16**.
   * **Region:** `asia-south1 (Mumbai)`.
   * **Zonal availability:** Select **Single zone** *(Do NOT select "Multiple zones / High Availability", which doubles the cost from ~\$9.50/mo to ~\$19/mo)*.
4. Under **Configuration options** (click to expand):
   * **Machine type:** Click **Change** $\rightarrow$ Select **Shared core** $\rightarrow$ **db-f1-micro** (1 vCPU, 0.6 GB RAM).
   * **Storage:** Select **SSD** $\rightarrow$ **10 GB** (Uncheck "Enable automatic storage increases" to avoid unexpected storage cost scaling).
   * **Data protection:**
     * Check **Automated backups** (7-day retention).
     * Check **Point-in-time recovery (PITR)**.
     * Keep **Deletion protection** checked to prevent accidental deletion.
5. Click **CREATE INSTANCE** (takes ~5 minutes).

### 7.2 — Create Application Database & User
1. Click on `epark-postgres-db` $\rightarrow$ In the left menu click **Databases** $\rightarrow$ Click **+ CREATE DATABASE**.
   * Name: `epark_parking` $\rightarrow$ Click **CREATE**.
2. In the left menu click **Users** $\rightarrow$ Click **+ ADD USER ACCOUNT**.
   * Username: `epark_user`
   * Password: Enter a strong application password.
   * Click **ADD**.

### 7.3 — Apply Initial Database Schema
Connect via `psql` (or Cloud Shell / Cloud SQL Auth Proxy) and apply the initial schema:
```bash
psql "postgresql://epark_user:<PASSWORD>@/epark_parking?host=/cloudsql/epark-niyantran-2026:asia-south1:epark-postgres-db" \
  -f migrations/001_initial_schema.sql
```

### 7.4 — Store Secrets in Secret Manager
1. Go to **Security** $\rightarrow$ **Secret Manager**.
2. Click **+ CREATE SECRET**:
   * **Name:** `DATABASE_URL`
   * **Secret value:** `postgresql://epark_user:<PASSWORD>@/epark_parking?host=/cloudsql/epark-niyantran-2026:asia-south1:epark-postgres-db`
   * Click **CREATE SECRET**.
3. Click **+ CREATE SECRET**:
   * **Name:** `ADMIN_API_KEY`
   * **Secret value:** Enter a strong random 256-bit secret token.
   * Click **CREATE SECRET**.
4. Grant Secret Access to the Cloud Run identity:
   * Go to **IAM & Admin** $\rightarrow$ find `492781508307-compute@developer.gserviceaccount.com`.
   * Click Edit (pencil icon) $\rightarrow$ **+ ADD ANOTHER ROLE** $\rightarrow$ select **Secret Manager Secret Accessor** (`roles/secretmanager.secretAccessor`).
   * Click **SAVE**.

### 7.5 — Attach Cloud SQL & Secrets to Cloud Run
1. Go to **Cloud Run** $\rightarrow$ click service `epark-niyantran`.
2. Click **EDIT & DEPLOY NEW REVISION**:
   * Under **Container**:
     * Port: `8080`
     * Capacity: 1 vCPU, 512 MiB RAM
   * Under **Scaling**:
     * Min instances: `0` *(scales to zero when idle for \$0 compute)*
     * Max instances: `5` *(caps maximum auto-scaling cost)*
   * Under **Cloud SQL connections**:
     * Click **+ ADD CONNECTION** $\rightarrow$ select `epark-niyantran-2026:asia-south1:epark-postgres-db`.
   * Under **Variables & Secrets** $\rightarrow$ click **+ REFERENCE A SECRET**:
     * Name: `DATABASE_URL` $\rightarrow$ Secret: `DATABASE_URL` $\rightarrow$ Version: `latest`
     * Name: `ADMIN_API_KEY` $\rightarrow$ Secret: `ADMIN_API_KEY` $\rightarrow$ Version: `latest`
     * Environment variable `DB_POOL_MAX`: `5` *(5 connections per container $\times$ max 5 containers = 25 connections max, perfectly sized for db-f1-micro)*
3. Click **DEPLOY**.

---

## Step 8: Cloud Scheduler for 5-Minute Reminder Sweep

**Purpose:** Pings your application every 5 minutes to trigger reminder SMS alerts for parking slots nearing tier boundaries, allowing Cloud Run to scale to zero between checks.  
**Cost:** The first 3 Cloud Scheduler jobs per month are permanently free.

1. In the navigation menu (☰), go to **Cloud Scheduler**.
2. Click **+ CREATE JOB**.
3. **Define the schedule:**
   * **Name:** `epark-reminder-sweep`
   * **Region:** `asia-south1 (Mumbai)`
   * **Frequency:** `*/5 * * * *` *(Every 5 minutes)*
   * **Timezone:** Select **India Standard Time (IST)**
   * Click **CONTINUE**.
4. **Configure the execution:**
   * **Target type:** Select **HTTP**
   * **URL:** `https://<YOUR_DEPLOYED_CLOUD_RUN_URL>/api/tasks/reminder-sweep`
   * **HTTP method:** **POST**
   * Under **HTTP headers**, click **+ ADD A HEADER**:
     * **Name:** `X-Admin-Key`
     * **Value:** *(The secret you entered for `ADMIN_API_KEY` in Secret Manager)*
5. Click **CREATE**.
