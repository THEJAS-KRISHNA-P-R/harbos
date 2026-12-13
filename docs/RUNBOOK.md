# HarbourOS — Operations & Ledger Integrity Runbook (`docs/RUNBOOK.md`)

## 1. Daily Harbour Morning Flow
1. **Weighing & QR Tagging (`/w/weighing`):** Weighing Operator selects landed vessel, selects species (Malayalam + English), captures integer gram weight, and locks the lot to print an HMAC-SHA256 signed QR sticker.
2. **Quality Certification (`/w/inspector`):** Authorized Inspector grades the lot under Section 21 (`A_EXPORT`, `A_DOMESTIC`, `B_PROCESS`, or `REJECTED_UNFIT`). Lots graded `REJECTED_UNFIT` are blocked from auction allocation.
3. **Pit Auction & Allocation (`/w/pit` & `/w/buyer`):** Licensed Auctioneer conducts the auction (`PHYSICAL_SHOUT`, `HYBRID_REMOTE`, `DUTCH_CLOCK`, `COOP_PROCUREMENT` s.19(2), or `HMS_DIRECT_TAKEOVER` s.10 proviso). Confirming a hammer drop runs all 8 statutory checks and posts a balanced double-entry journal in the same PostgreSQL transaction.
4. **End-of-Day Accounting & UTR Reconciliation (`/w/harbour`):** HMS Accountant generates the payout CSV batch, reconciles the bank UTR reference, and downloads the Section 22 Statutory Return.

## 2. Continuous SHA-256 Ledger Verification & Honest Limits (§8)
- Run `npx tsx scripts/verify-ledger.ts` (or call `GET /api/v1/ledger/verify`) to recompute the entire SHA-256 hash chain from genesis (`0000...0000`) in TypeScript and compare against `ledger.entries`.
- **Honest Limit (§8):** Database `BEFORE UPDATE OR DELETE` triggers block mutations by the runtime application role, whereas a database superuser/owner with `ALTER TABLE ... DISABLE TRIGGER` could rewrite underlying storage. Running `scripts/verify-ledger.ts` and anchoring the daily `headHash` externally (e.g. emailed daily by the HMS Chief Accountant) detects any out-of-band storage tampering.

## 3. Database Role Provisioning & Secrets Management
HarbourOS enforces strict least-privilege separation across two distinct application database roles:

| Role Name | Privileges | Target URL Variable | Purpose |
|---|---|---|---|
| `harbour_app` | `LOGIN, NOBYPASSRLS, NOCREATEDB, NOCREATEROLE` | `DATABASE_URL` | All normal tenant requests. Bound to `app.tenant_id` per request via `withTenant()`. Forbidden from accessing platform-only tables (`core.otp_challenges`, `core.refresh_tokens`, `core.schema_migrations`). Immutable ledger rows cannot be updated, deleted, or truncated. |
| `harbour_platform` | `LOGIN, BYPASSRLS` (`bypassrls` mode) **or** `LOGIN, NOBYPASSRLS` + table owner (`owner` mode) | `DATABASE_PLATFORM_URL` | Pre-auth lookups (phone-to-user resolution, OTP verification, rotating refresh tokens), scheduled jobs, and cross-tenant platform governance. |

### Deployment Mode Selection (`RLS_PLATFORM_MODE`)
1. **Option A — Self-Hosted PostgreSQL (`RLS_PLATFORM_MODE=bypassrls`, default):**
   - `harbour_platform` receives `BYPASSRLS` (`NOSUPERUSER, NOCREATEDB, NOCREATEROLE`).
   - All 33 tenant tables retain `ENABLE ROW LEVEL SECURITY` and `FORCE ROW LEVEL SECURITY`.
   - Migrate & verify:
     ```bash
     export RLS_PLATFORM_MODE=bypassrls
     export DATABASE_PLATFORM_URL="postgres://admin_user:admin_pass@host:5432/harbour_db"
     export HARBOUR_APP_PASSWORD="<generated-app-secret-32-chars>"
     export HARBOUR_PLATFORM_PASSWORD="<generated-platform-secret-32-chars>"
     npm run migrate
     DATABASE_URL="postgres://harbour_app:${HARBOUR_APP_PASSWORD}@host:5432/harbour_db" \
     DATABASE_PLATFORM_URL="postgres://harbour_platform:${HARBOUR_PLATFORM_PASSWORD}@host:5432/harbour_db" \
       npx tsx scripts/verify-rls.ts
     ```
2. **Option B — Managed PostgreSQL without `BYPASSRLS` (`RLS_PLATFORM_MODE=owner` — Cloud SQL, AWS RDS, Supabase):**
   - Managed Postgres providers disallow granting `BYPASSRLS` to customer roles. Setting `RLS_PLATFORM_MODE=owner` configures `harbour_platform` as `NOBYPASSRLS`, transfers table ownership of `core/harbour/auction/ledger/sync` tables to `harbour_platform`, and sets `NO FORCE ROW LEVEL SECURITY` so ONLY the owner (`harbour_platform`) can execute cross-tenant platform queries while `harbour_app` remains strictly isolated by RLS across all 33 tenant tables.
   - Migrate & verify:
     ```bash
     export RLS_PLATFORM_MODE=owner
     export DATABASE_PLATFORM_URL="postgres://admin_user:admin_pass@host:5432/harbour_db"
     export HARBOUR_APP_PASSWORD="<generated-app-secret-32-chars>"
     export HARBOUR_PLATFORM_PASSWORD="<generated-platform-secret-32-chars>"
     npm run migrate
     RLS_PLATFORM_MODE=owner \
     DATABASE_URL="postgres://harbour_app:${HARBOUR_APP_PASSWORD}@host:5432/harbour_db" \
     DATABASE_PLATFORM_URL="postgres://harbour_platform:${HARBOUR_PLATFORM_PASSWORD}@host:5432/harbour_db" \
       npx tsx scripts/verify-rls.ts
     ```
3. **Export to Platform Secrets Manager (e.g., GCP Secret Manager / AWS Secrets Manager):**
   - Store `harbour_app` connection string as `DATABASE_URL`: `postgres://harbour_app:<app-pass>@pgbouncer:6432/harbour_db?sslmode=require`
   - Store `harbour_platform` connection string as `DATABASE_PLATFORM_URL`: `postgres://harbour_platform:<platform-pass>@host:5432/harbour_db?sslmode=require`
4. **Container Boot Configuration:**
   - Inject `DATABASE_URL`, `DATABASE_PLATFORM_URL`, and `RLS_PLATFORM_MODE` (`bypassrls` or `owner`) directly as runtime environment variables.
   - Neither application role is ever granted `SUPERUSER` or `CREATEROLE`.

## 4. Cloud Run Deployment (`.github/workflows/deploy.yml`)

Deployments run via `workflow_dispatch` (selecting `staging`, `pilot-munambam`, or `production`) or on Git tag push (`v*.*.*-pilot` -> `pilot-munambam`, `v*.*.*` -> `production`). The workflow refuses to deploy unless `CI & Quality Gates` (`ci.yml`) has already succeeded on the exact commit SHA (`verify-ci-green`).

### One-Time GCP & GitHub Environment Setup
1. **Artifact Registry:** Create a Docker repository named `harbouros` in `asia-south1`.
2. **Cloud SQL for PostgreSQL 16:** Provision with Point-in-Time Recovery (PITR) and private IP / VPC connector, configure `RLS_PLATFORM_MODE=owner`, and create two non-superuser database roles (`harbour_app` and `harbour_platform`).
3. **Secret Manager Secrets:** Create the **13 runtime secrets** referenced by `deploy/cloud-run-web.yaml` and `deploy/cloud-run-worker.yaml` (all bound at version `latest`). Every symmetric secret must be cryptographically distinct (`>= 32` random bytes); `parseEnvConfig()` fails closed on boot if any two secrets share the same value:
   - `harbouros-database-app-url` (`DATABASE_URL` — `harbour_app` role via PgBouncer / pooler)
   - `harbouros-database-platform-url` (`DATABASE_PLATFORM_URL` — `harbour_platform` role)
   - `harbouros-jwt-access-secret` (`JWT_ACCESS_SECRET` — `>= 32` random bytes, JWT signing only)
   - `harbouros-qr-hmac-secret` (`QR_HMAC_SECRET` — distinct `>= 32` random bytes, lot/gate-pass QR signing only)
   - `harbouros-payments-webhook-secret` (`PAYMENTS_WEBHOOK_SECRET` — distinct Razorpay webhook HMAC secret)
   - `harbouros-bank-nodal-webhook-secret` (`BANK_NODAL_WEBHOOK_SECRET` — distinct Bank Nodal ISO 20022 webhook HMAC secret)
   - `harbouros-app-encryption-key` (`APP_ENCRYPTION_KEY` — distinct AES-256-GCM envelope key for beneficiary bank account numbers at rest)
   - `harbouros-razorpay-key-id` (`RAZORPAY_KEY_ID` — Razorpay live/test API key ID)
   - `harbouros-razorpay-key-secret` (`RAZORPAY_KEY_SECRET` — Razorpay live/test API key secret)
   - `harbouros-msg91-auth-key` (`MSG91_AUTH_KEY` — DLT-registered MSG91 API key)
   - `harbouros-msg91-otp-template-id` (`MSG91_OTP_TEMPLATE_ID` — DLT-approved OTP template ID for `/api/v5/otp`)
   - `harbouros-msg91-lot-sold-template-id` (`MSG91_LOT_SOLD_TEMPLATE_ID` — DLT-approved Flow template ID for `LOT_SOLD`)
   - `harbouros-msg91-payout-ready-template-id` (`MSG91_PAYOUT_READY_TEMPLATE_ID` — DLT-approved Flow template ID for `PAYOUT_READY`)
   - *(Optional, when `BANK_VERIFICATION_PROVIDER=razorpayx`)*: `RAZORPAYX_KEY_ID`, `RAZORPAYX_KEY_SECRET`, `RAZORPAYX_ACCOUNT_NUMBER`.
4. **Workload Identity Federation (WIF):** Configure a GCP WIF provider + deploy service account with `roles/artifactregistry.writer`, `roles/run.admin`, and `roles/iam.serviceAccountUser` on the Cloud Run runtime service account.
5. **GitHub Environment Secrets (`staging` / `pilot-munambam` / `production`):**
   - `GCP_PROJECT_ID`
   - `GCP_WORKLOAD_IDENTITY_PROVIDER`
   - `GCP_SERVICE_ACCOUNT`
   - `DATABASE_MIGRATION_URL` (owner connection string used only during migration step)
   - `HARBOUR_APP_PASSWORD` & `HARBOUR_PLATFORM_PASSWORD`

### Deploy Pipeline Stages
1. **Fresh Deploy Step 1 — Bootstrap the First `SUPER_ADMIN`:** Production deployments skip the demo seed, so a newly migrated database has zero users. Immediately after the first migration, bootstrap the initial platform super-admin using the platform database role:
   ```bash
   DATABASE_PLATFORM_URL="postgres://harbour_platform:${HARBOUR_PLATFORM_PASSWORD}@host:5432/harbour_db?sslmode=require" \
     npm run admin:bootstrap -- --phone +91XXXXXXXXXX --name "Harbour Commissioner"
   ```
   - Idempotent if re-run with the same `--phone`.
   - Refuses to create a second `SUPER_ADMIN` unless `--force-additional` is explicitly passed.
   - Auto-creates the `platform-root` tenant if `core.tenants` is empty and writes an immutable `SUPER_ADMIN_BOOTSTRAPPED` entry to `ledger.audit_logs`.
2. `verify-ci-green`: Confirms a successful completed `ci.yml` run exists for `${GITHUB_SHA}`.
3. Preflight & static gates: Fails loudly if any required secret is missing, then runs `npm run lint`, `npm run check:actions`, `npm run check:deploy`, `npm run build`, and `npm run check:budget`.
4. Image build & push: Builds the digest-pinned multi-stage `Dockerfile` (Vite web bundle + esbuild `dist/server/web.js` & `dist/server/worker.js`, production dependencies only, non-root `USER node`, `/readyz` `HEALTHCHECK`, zero `tsx` at runtime) and pushes `asia-south1-docker.pkg.dev/${GCP_PROJECT_ID}/harbouros/harbouros:${GITHUB_SHA}`.
5. Owner-role migration: Runs `DATABASE_PLATFORM_URL="$DATABASE_MIGRATION_URL" RLS_PLATFORM_MODE=owner npm run migrate` (all 20 migrations `001`–`020`) before traffic shift.
6. Revision capture & deploy: Records the currently serving web revision, renders `IMAGE_PLACEHOLDER` in `deploy/cloud-run-web.yaml` (`timeoutSeconds: 3600` for SSE streams with 15s server heartbeats and client `Last-Event-ID` reconnect, running `node dist/server/web.js`) and `deploy/cloud-run-worker.yaml` (`node dist/server/worker.js`), and applies both via `gcloud run services replace`.
7. Post-deploy smoke & automatic rollback: Verifies `GET /readyz` (`200`), `GET /healthz` (`200`), `Content-Security-Policy` containing `frame-ancestors 'none'`, and worker `Ready=True` status. If smoke fails and a previous web revision existed, the workflow immediately routes 100% of web traffic back to the previous revision.

### Manual Rollback
```bash
# List recent revisions
gcloud run revisions list --service=harbouros-web --region=asia-south1

# Route 100% traffic back to a known-good revision
gcloud run services update-traffic harbouros-web \
  --region=asia-south1 \
  --to-revisions="<PREVIOUS_REVISION>=100"
```

### Manifest–Config Parity Gate (`npm run check:deploy`)
Every PR and deploy runs `scripts/check-deploy.ts`, which validates the root `Dockerfile` (digest-pinned `node:22`, multi-stage, non-root, `/readyz` `HEALTHCHECK`, bundled `dist/server/web.js`, zero runtime `tsx`), `.dockerignore`, `package.json` (`start` script & no `tsx` in `dependencies`), SSE 15s heartbeat + `Last-Event-ID` reconnect, `deploy/cloud-run-web.yaml` (`timeoutSeconds: 3600`, `node dist/server/web.js`) and `deploy/cloud-run-worker.yaml` (`node dist/server/worker.js`), rejects reserved `PORT` env overrides or non-versioned `secretKeyRef` keys, boots `parseEnvConfig()` with each manifest's exact production environment, and runs negative controls (dropping `JWT_ACCESS_SECRET` and reusing a secret across purposes) to prove fail-closed validation is active.

## 5. Money Paths: Beneficiary KYC, Server Payout Files & Buyer Escrow
1. **Beneficiary Bank Verification (`/w/harbour` → Beneficiary Bank Accounts):**
   - Covers `FISHERMAN`, `AUCTIONEER`, `HMS`, and `COOP` beneficiaries in `harbour.beneficiary_bank_accounts`.
   - Account numbers are AES-256-GCM envelope-encrypted at rest using `APP_ENCRYPTION_KEY` (with tenant+row AAD) and masked in every API response.
   - Verify via RazorpayX penny-drop (`BANK_VERIFICATION_PROVIDER=razorpayx`) or the audited two-operator manual fallback (`HARBOUR_ADMIN` Key 1 → `ACCOUNTANT` Key 2). Unverified accounts are strictly excluded from payout batches (`422`).
   - DPDP erasure zeroes ciphertext and marks accounts `ERASED` while preserving financial ledger integrity.
2. **Server-Side Payout Files & Reconciliation:**
   - Generate batches via `POST /api/v1/payout-batches` and download bank files strictly from the server: `GET /api/v1/payout-batches/:batchId/file?format=FEDERAL_BANK|SBI_CINB|RAZORPAYX`.
   - The server decrypts verified account numbers in-memory, verifies that row totals equal the persisted batch total (failing closed on mismatch), and tracks lifecycle states `GENERATED → SUBMITTED → PARTIALLY_RECONCILED → RECONCILED`.
   - Any `FAILED` or `RETURNED` item posts a balanced compensating journal restoring the beneficiary's payable balance so it can be retried in a new batch via `POST /api/v1/payout-batches/:batchId/retry-failed`.
3. **Buyer Escrow Top-Ups & Webhooks:**
   - Buyers create server-mapped intents (`POST /api/v1/buyers/:buyerId/payment-intents` → `payments.payment_intents`).
   - Provider callbacks (`POST /api/v1/webhooks/payments/razorpay`) verify the Razorpay HMAC-SHA256 signature with `PAYMENTS_WEBHOOK_SECRET`, match the server-stored intent amount/tenant/buyer, deduplicate on event ID, and post balanced escrow credits.
   - Bank-nodal webhooks (`POST /api/v1/webhooks/bank-nodal`) verify ISO 20022 payloads using `BANK_NODAL_WEBHOOK_SECRET` (never `QR_HMAC_SECRET`).
   - Background worker polls stuck `PENDING` payment intents (`reconcileStuckPaymentIntents`) and reconciles settled items automatically.

## 6. Harbour Business Day, Multi-Floor Pits & Scale Operations
- **IST Business Day (`Asia/Kolkata`):** Every tenant carries a `timezone` column (default `Asia/Kolkata`). Licence validity, seasonal monsoon trawl-ban boundaries, payout batch codes, policy effective dates, daily ledger anchors, and report ranges are computed via `businessDate(nowIso, tenantTz)` so 00:00–05:30 IST never drifts into the prior UTC calendar day.
- **Multiple Auction Floors (`auction.floors`):** Harbours operate concurrent pits/halls (`GET/POST /api/v1/auction/floors`), each with independent active lots, leader leases, fencing tokens, SSE streams, and TV display boards.
- **Bid, Hammer & Dutch Clock Integrity:** Bids require an open session, an inspected & active lot on that floor, positive price, English minimum increment enforcement, and §19 floor-price `BLOCK`/`WARN` enforcement at bid time. Dutch descending clocks compute prices server-side from `dutch_started_at`, ignore client-supplied prices, clamp at the §19 floor under `BLOCK`, and award the first valid `POST /api/v1/auction/floor/dutch/stop` atomically. In `HYBRID_REMOTE` and `DUTCH_CLOCK` modes, hammering a lot requires matching the floor's winning bid (`409 HAMMER_BID_MISMATCH` otherwise); auctioneer overrides require an explicit `overrideReason` (`>= 5` chars) and are persisted and audited (`HAMMER_BID_OVERRIDE`).
- **Lot Lifecycle & Scale Endpoints:** Supports two-person `VOIDED` (with void tag reprint), fisher `WITHDRAWN`, audited pre-allocation weight correction (`PATCH /api/v1/lots/:lotId/weight`), and `UNSOLD` carry-over/return on session close. High-volume mornings use keyset-paginated `GET /api/v1/lots/open`, role-scoped `/api/v1/fishers/:fishermanId/passbook` and `/api/v1/buyers/:buyerId/summary`, and business-date-bounded (<= 92 days) streaming RFC 4180 CSV reports.
- **Fisher Bonus Escrow Annual Release (§16(3)(c)):** Harbours configure the annual release month (`PATCH /api/v1/bonus-escrow-releases/schedule`), compute per-fisher entitlements directly from `FISHERMAN_BONUS_ESCROW` (`2300-FSH-*`) ledger balances, propose a release run (`POST /api/v1/bonus-escrow-releases`), and require a distinct second operator (`ACCOUNTANT` ↔ `HARBOUR_ADMIN` / `SUPER_ADMIN`) to approve (`POST /api/v1/bonus-escrow-releases/:releaseId/approve`). Approval atomically posts a balanced `BONUS_RELEASE` journal (`DR 2300-FSH-*`, `CR 2010-FSH-*`), creates a verified `FISHERMAN_BONUS_RELEASE` payout batch + `PAYOUT_BATCH` journal, and feeds the statutory `GET /api/v1/reports/bonus-escrow-release` report (JSON & RFC 4180 CSV).

## 7. Operations: Operators, Tenant Offboarding, DLT Templates, GST & SaaS Billing
1. **Operator Management (`/w/harbour` → Audit & Operators):**
   - `HARBOUR_ADMIN` and `SUPER_ADMIN` can search operators, update names/roles/entity links, deactivate/reactivate accounts, revoke all active JWT + refresh sessions immediately (`POST /api/v1/admin/users/:userId/revoke-sessions`), clear OTP lockouts, and set/reset `scrypt` supervisor PINs. Every action is recorded in `core.audit_logs`, and `HARBOUR_ADMIN` is strictly blocked from creating, promoting, or modifying `SUPER_ADMIN` or cross-tenant accounts.
2. **Tenant Suspension & Offboarding (`/w/platform` → Governance & CLI):**
   - Suspending a tenant (`POST /api/v1/platform/tenants/:tenantId/suspend`) enforces server-side read-only mode (`403 TENANT_SUSPENDED` on all tenant mutations) while keeping read/export access available.
   - Offboarding exports a full secret-redacted tenant archive (omitting `supervisor_pin_hash`, encrypted bank account numbers, OTP challenges, and refresh token hashes) via the Platform UI or CLI:
     ```bash
     DATABASE_PLATFORM_URL="postgres://harbour_platform:${HARBOUR_PLATFORM_PASSWORD}@host:5432/harbour_db?sslmode=require" \
       npm run tenant:export -- --tenant <tenant_id> --out /secure/exports/<tenant_id>-offboard.json
     ```
3. **SMS/WhatsApp DLT Template Registry (`/w/harbour` → Masterdata → Notification Templates):**
   - Manage tenant-specific DLT template mappings (`OTP_LOGIN`, `LOT_SOLD`, `PAYOUT_READY`, etc.) for English (`en`) and Malayalam Unicode (`ml`).
   - `Msg91SmsAdapter` routes `OTP_LOGIN` exclusively to `/api/v5/otp` and all other registered templates to `/api/v5/flow/` (setting `unicode: "1"` for `ml`). Unknown or unregistered template codes move straight to `DEAD_LETTER` and are never sent via the OTP template.
4. **GST Tax Invoices, Bills of Supply & Monthly GSTR-1 Export (`/w/harbour` → Accounting):**
   - Issue concurrency-safe, gap-free FY-scoped **Tax Invoices** for buyer fee + GST (splitting intra-state CGST+SGST vs inter-state IGST automatically from supplier/buyer GSTIN state codes; HSN/SAC pulled from tenant policy) and **Bills of Supply** for 0%-exempt fresh fish sales (`HSN 0302`) via `POST /api/v1/gst-documents/from-allocation/:allocationId`.
   - Download A4 PDF documents (`GET /api/v1/gst-documents/:documentId/pdf`, with buyer IDOR protection) and monthly GSTR-1-ready RFC 4180 CSV filings (`GET /api/v1/gst-documents/gstr1?month=YYYY-MM`).
5. **SaaS Billing — Mode A (`/w/platform` → Governance):**
   - Configure per-tenant monthly Mode A SaaS fees (`PUT /api/v1/saas/subscriptions/:tenantId`), issue monthly platform GST tax invoices via the shared GST engine (`POST /api/v1/saas/invoices/generate`), record settlements (`POST /api/v1/saas/invoices/:saasInvoiceId/mark-paid`), and evaluate overdue grace periods (`POST /api/v1/saas/billing/evaluate-grace`: `ACTIVE → GRACE_PERIOD → SUSPENDED`, auto-restoring to `ACTIVE` upon full payment). Revenue-share modes are rejected (`422 REVENUE_SHARE_SIGNOFF_REQUIRED`) unless both the active commission policy and recorded legal sign-off exist.

## 8. Failed Payouts Recovery Runbook
When the corporate bank portal (Federal Bank, SBI CINB, or RazorpayX) returns a partial or full rejection for a payout batch:
1. **Mark Returned / Failed Items:** In `/w/harbour` → Accounting → Payout Batches (or via `POST /api/v1/payout-batches/:batchId/reconcile-items`), record `PAID` items with their bank UTR and mark failed items `FAILED` or `RETURNED` with the bank rejection reason (e.g., invalid IFSC, dormant account, name mismatch).
   - HarbourOS atomically transitions the batch to `PARTIALLY_RECONCILED` (or `RECONCILED` if all items settled) and posts a **balanced compensating contra-journal** restoring each failed beneficiary's payable balance (`CR 2010-FSH-*` / `2150-LIC-*`, `DR 1010-BANK-CLEARING`).
2. **Fix & Re-Verify Beneficiary Bank KYC:** Update the beneficiary's account details in `/w/harbour` → Beneficiary Bank Accounts and complete RazorpayX penny-drop or two-operator manual KYC verification. Unverified accounts are blocked from payout inclusion (`422`).
3. **Create Retry Batch & Export Fresh Bank File:** Trigger `POST /api/v1/payout-batches/:batchId/retry-failed` to generate a new payout batch containing only the failed items, download the server-generated bank file (`GET /api/v1/payout-batches/:newBatchId/file?format=...`), upload to the corporate banking portal, and reconcile the resulting UTRs.
4. **Verify Ledger Integrity:** Run `GET /api/v1/ledger/verify` and confirm zero imbalance and intact SHA-256 hash chain.

## 9. End-of-Day Harbour Close Runbook
Execute after the morning/evening auction floors conclude (using the harbour's `Asia/Kolkata` business date):
1. **Close Auction Sessions & Disposition Unsold Boxes:** Close every active floor session (`POST /api/v1/auction/sessions/:sessionId/close`). Review the returned unsold-box summary (`CARRY_OVER` vs `RETURN_TO_FISHER` per tenant policy).
2. **Reconcile Offline Queues:** Confirm dockside weighing tablets are back online and their IndexedDB `harbouros_offline_db` queues have drained cleanly (`0 queued`).
3. **Issue Statutory GST Documents:** Generate Tax Invoices for buyer fees + GST and Bills of Supply for completed allocations (`POST /api/v1/gst-documents/from-allocation/:allocationId`); at month-end download `GET /api/v1/gst-documents/gstr1?month=YYYY-MM`.
4. **Generate & Reconcile Bank Payout Batch:** Create the daily payout batch (`POST /api/v1/payout-batches`), download the server-generated bank file, upload to corporate banking, and reconcile UTRs.
5. **Verify & Externally Anchor the Ledger Chain:**
   ```bash
   DATABASE_PLATFORM_URL="$DATABASE_PLATFORM_URL" npx tsx scripts/verify-ledger.ts
   ```
   Record the verified `headHash` and `entryCount`, export the §22 Statutory Return (`GET /api/v1/reports/statutory-return`), and download the HMAC-SHA256 Signed Audit Archive JSON for off-site archival.

## 10. Backup & Restore Drill (Cloud SQL PITR / `pg_restore`)
Perform monthly and prior to pilot launch on an isolated staging database (never overwrite production):
1. **Verify Automated Backups & PITR:** Confirm Cloud SQL PostgreSQL 16 has automated daily backups (30+ day retention) and transaction-log PITR enabled (7+ days).
2. **Restore Snapshot into Drill Instance:**
   ```bash
   # Example Cloud SQL clone to a point in time (or pg_restore from encrypted dump)
   gcloud sql instances clone harbouros-prod harbouros-restore-drill \
     --point-in-time="$(date -u -d '1 hour ago' +%Y-%m-%dT%H:%M:%SZ)"
   ```
3. **Validate Schema, RLS, and Hash-Chain Integrity on Restored DB:**
   ```bash
   RLS_PLATFORM_MODE=owner \
   DATABASE_URL="postgres://harbour_app:${HARBOUR_APP_PASSWORD}@<drill-host>:5432/harbour_db?sslmode=require" \
   DATABASE_PLATFORM_URL="postgres://harbour_platform:${HARBOUR_PLATFORM_PASSWORD}@<drill-host>:5432/harbour_db?sslmode=require" \
     npx tsx scripts/verify-rls.ts

   DATABASE_PLATFORM_URL="postgres://harbour_platform:${HARBOUR_PLATFORM_PASSWORD}@<drill-host>:5432/harbour_db?sslmode=require" \
     npx tsx scripts/verify-ledger.ts
   ```
4. **Verify Financial Parity & Tear Down:** Compare the restored `headHash` and `entryCount` against the externally archived end-of-day seal, verify `/readyz` returns `200`, record drill duration (RTO/RPO) in the operations log, and delete the temporary drill instance.

## 11. Observability, Error Reporting & Alerting
1. **Sentry-Compatible Error Reporting (Off by Default):**
   - Implemented behind `ErrorReporterPort` (`src/server/ports/error-reporter.ts`, `src/server/adapters/error-reporter-sentry.ts`).
   - Disabled (`NoopErrorReporter`) when `SENTRY_DSN` is unset. Set `SENTRY_DSN`, `SENTRY_ENVIRONMENT`, and `SENTRY_RELEASE` to enable zero-dependency Sentry Envelope v7 reporting with automatic redaction of secrets, PINs, tokens, and bank account numbers.
2. **Prometheus Metrics (`GET /api/v1/metrics` with `Accept: text/plain`):**
   - Authenticated via `HARBOUR_ADMIN` or `SUPER_ADMIN` Bearer token.
   - Emits all 6 critical operational gauges/counters:
     - `harbouros_outbox_pending_max_age_seconds` & `harbouros_outbox_pending_count`
     - `harbouros_outbox_dead_letter_count` & `harbouros_outbox_dead_letter_total`
     - `harbouros_ledger_verify_ok` & `harbouros_ledger_verify_checked_tenants`
     - `harbouros_http_requests_total` & `harbouros_http_5xx_total`
     - `harbouros_sse_clients_connected{tenant_id="..."}`
     - `harbouros_db_pool_total_connections`, `_idle_connections`, `_waiting_clients`, `_max_connections`, and `_saturation_ratio`
3. **Alert Rules (`deploy/prometheus-alerts.yaml`):**
   - Mount `deploy/prometheus-alerts.yaml` in Prometheus / Google Cloud Managed Service for Prometheus to page on-call on ledger integrity failure (`== 0`), outbox lag (`> 120s`), dead-letter events (`> 0`), 5xx ratio (`> 1%`), SSE connection surge (`> 250/tenant`), or DB pool saturation (`> 85%`).

## 12. Final Launch Checklist

> **Architecture Note:** HarbourOS runs on a single unified **Express 4 + React 19 + PostgreSQL 16** architecture bundled with esbuild (`dist/server/web.js` + `dist/server/worker.js`, zero `tsx` at runtime). Legacy `/backend-go` was retired in Phase 1 to eliminate dual-runtime drift.

| Area / Deliverable | Done in code | Verified by test | Requires human |
| :--- | :--- | :--- | :--- |
| **Container & Cloud Run Deploy** | Digest-pinned 3-stage `Dockerfile`, `.dockerignore`, esbuild `web.js` + `worker.js`, non-root `USER node`, `/readyz` `HEALTHCHECK`, `timeoutSeconds: 3600` + 15s SSE heartbeats + `Last-Event-ID`. | `npm run check:deploy`, `npm run build`, `npm run check:budget`, `scripts/smoke-prod.ts`, `npm run check:actions`. | Run `docker build` + runtime hygiene check on Docker host; provision Artifact Registry, WIF, and Cloud Run services. |
| **PostgreSQL 16, RLS & PgBouncer** | 20 immutable migrations (`001`–`020`) across 6 schemas, dual roles (`harbour_app` / `harbour_platform`), 50 tenant-scoped RLS tables (`FORCE RLS` / `owner` mode), append-only ledger triggers. | `npm test` (224 DB/API/RLS/concurrency/multi-instance tests), `scripts/verify-rls.ts` (50/50 tables), `scripts/verify-ledger.ts`. | Provision Cloud SQL PG16 with PITR + PgBouncer (`pool_mode=transaction`); run `bash scripts/ci-pgbouncer.sh`; run monthly PITR restore drill. |
| **First Admin & Production Gating** | `npm run admin:bootstrap` CLI (idempotent, `--force-additional` guard, audit log); demo/proof/rush/simulate routes return `404` in production; proofs rollback in demo mode. | `tests/api/phase1-deploy-blockers.test.ts`, `scripts/smoke-prod.ts`. | Run `npm run migrate` + `npm run admin:bootstrap -- --phone +91... --name "..."` on fresh production DB. |
| **Beneficiary Bank KYC & Payout Files** | AES-256-GCM encrypted `harbour.beneficiary_bank_accounts` (`APP_ENCRYPTION_KEY`), RazorpayX penny-drop + two-operator manual KYC, server-side `FEDERAL_BANK`/`SBI_CINB`/`RAZORPAYX` files, failed-item compensating journals. | `tests/unit/phase2-bank-and-crypto.test.ts`, `tests/api/phase2-money-paths.test.ts`. | Populate `APP_ENCRYPTION_KEY` & optional `RAZORPAYX_*`; test ₹1 live payout file upload with harbour's corporate banking portal; complete beneficiary KYC before Day 1. |
| **Buyer Escrow & Payment Webhooks** | `PaymentsPort` + Razorpay adapter, `payments.payment_intents`, HMAC-verified Razorpay & ISO 20022 bank-nodal webhooks with distinct split secrets, worker stuck-intent reconciler. | `tests/api/phase2-money-paths.test.ts`, `scripts/check-deploy.ts` (negative secret-reuse controls). | Provision Razorpay live keys & distinct webhook secrets in Secret Manager; register live webhook URLs in Razorpay & nodal bank portals. |
| **Harbour Day, Multi-Floor Pits & Bonus Escrow** | `Asia/Kolkata` business date, keyset pagination (600+ lots), lot lifecycle (`VOIDED`/`WITHDRAWN`/`UNSOLD`/weight edit), multi-floor `auction.floors`, server-clock Dutch auction, hammer-bid matching + audited override, annual §16(3)(c) Bonus Escrow release. | `tests/unit/phase3-business-day-and-dutch.test.ts`, `tests/api/phase3-harbour-day.test.ts` (600-lot scale, 5-way Dutch stops, clock skew, 2 floors). | Confirm harbour's species floor prices (`WARN`/`BLOCK`), annual bonus release month, and physical auctioneer floor roster. |
| **Operators, Tenant Offboarding, GST & Mode A SaaS** | Operator lifecycle + session revocation + anti-escalation; tenant suspend & secret-redacted `npm run tenant:export`; gap-free FY GST Tax Invoices, Bills of Supply (PDF), GSTR-1 CSV; Mode A SaaS billing + grace suspension. | `tests/unit/phase4-gst-and-templates.test.ts`, `tests/api/phase4-operations.test.ts`, `npm run check:openapi` (124 routes). | Verify HMS & platform GSTINs, HSN/SAC codes, and state codes; complete Kerala Act 16 legal sign-off (`docs/LEGAL_REVIEW.md`) if deviating from Mode A. |
| **SMS/WhatsApp DLT Templates** | `core.notification_templates` registry (EN + ML Unicode), MSG91 `/api/v5/otp` vs `/api/v5/flow/` routing, unknown codes -> `DEAD_LETTER`, required production template ID env vars. | `tests/unit/phase4-gst-and-templates.test.ts`, `tests/api/phase4-operations.test.ts`, `tests/api/c1-backend-compliance.test.ts`. | Register TRAI DLT entity, sender ID, and approve EN + ML Unicode templates (`OTP_LOGIN`, `LOT_SOLD`, `PAYOUT_READY`) with MSG91 / Meta WhatsApp. |
| **Offline Field Reliability & Malayalam i18n** | Version-stamped role-scoped IndexedDB masterdata cache (`masterdataVersion`), staleness banner, SW shell/asset caching, offline weighing queue; all `TODO-REVIEW-ML` resolved + `docs/I18N_MALAYALAM_REVIEW.md`. | `tests/unit/phase5-reliability-and-observability.test.ts`, `tests/api/phase5-observability-and-snapshot.test.ts`, Playwright offline-reload-weigh E2E, `npm run check:i18n`. | Native Malayalam speaker sign-off on `docs/I18N_MALAYALAM_REVIEW.md`; shadow-pilot day at Munambam/target harbour (`docs/PILOT_KIT.md`) with dockside tablets, BLE/Serial scales & thermal printers. |
| **Observability & Alerting** | `ErrorReporterPort` + opt-in Sentry Envelope v7 adapter (default off), Prometheus `GET /api/v1/metrics` (6 metric families), `deploy/prometheus-alerts.yaml`. | `tests/unit/phase5-reliability-and-observability.test.ts`, `tests/api/phase5-observability-and-snapshot.test.ts`. | Configure `SENTRY_DSN` (optional), wire Prometheus scrape + `deploy/prometheus-alerts.yaml` into PagerDuty/Slack/email alerting. |
| **Fresh-Harbour Zero-Demo Full Day** | Blank-DB migrate -> `admin:bootstrap` -> `demoMode: false` -> onboard real harbour -> weigh -> inspect -> 2-floor concurrent auction -> Razorpay webhook -> `FEDERAL_BANK` payout file -> UTR reconcile -> GST PDFs & GSTR-1 -> session close -> ledger verify. | `tests/api/fresh-harbour-full-day.test.ts` (zero demo seed, zero demo routes reachable). | Execute live shadow pilot day on real harbour hardware & live provider credentials. |



