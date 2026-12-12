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
3. **Secret Manager Secrets:** Create the **11 runtime secrets** referenced by `deploy/cloud-run-web.yaml` and `deploy/cloud-run-worker.yaml` (all bound at version `latest`). Every symmetric secret must be cryptographically distinct (`>= 32` random bytes); `parseEnvConfig()` fails closed on boot if any two secrets share the same value:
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
   - `harbouros-msg91-otp-template-id` (`MSG91_OTP_TEMPLATE_ID` — DLT-approved OTP template ID)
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
5. Owner-role migration: Runs `DATABASE_PLATFORM_URL="$DATABASE_MIGRATION_URL" RLS_PLATFORM_MODE=owner npm run migrate` (all 18 migrations `001`–`018`) before traffic shift.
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
- **Bid & Dutch Clock Integrity:** Bids require an open session, an inspected & active lot on that floor, positive price, English minimum increment enforcement, and §19 floor-price `BLOCK`/`WARN` enforcement at bid time. Dutch descending clocks compute prices server-side from `dutch_started_at`, ignore client-supplied prices, clamp at the §19 floor under `BLOCK`, and award the first valid `POST /api/v1/auction/floor/dutch/stop` atomically.
- **Lot Lifecycle & Scale Endpoints:** Supports two-person `VOIDED` (with void tag reprint), fisher `WITHDRAWN`, audited pre-allocation weight correction (`PATCH /api/v1/lots/:lotId/weight`), and `UNSOLD` carry-over/return on session close. High-volume mornings use keyset-paginated `GET /api/v1/lots/open`, role-scoped `/api/v1/fishers/:fishermanId/passbook` and `/api/v1/buyers/:buyerId/summary`, and business-date-bounded (<= 92 days) streaming RFC 4180 CSV reports.

## 7. What a Human Must Still Do Before Production Go-Live
1. **Provision Cloud Infrastructure:** Create Cloud SQL PostgreSQL 16 (with PITR + private IP), PgBouncer (`pool_mode = transaction`), Artifact Registry (`harbouros` in `asia-south1`), and GCP Workload Identity Federation for GitHub Actions.
2. **Populate All 11 Secret Manager Secrets:** Generate cryptographically distinct 32+ byte keys for `JWT_ACCESS_SECRET`, `QR_HMAC_SECRET`, `PAYMENTS_WEBHOOK_SECRET`, `BANK_NODAL_WEBHOOK_SECRET`, and `APP_ENCRYPTION_KEY`; load Razorpay live credentials, MSG91 DLT credentials, and least-privilege DB URLs (`harbour_app` / `harbour_platform`). Optionally configure `RAZORPAYX_*` if enabling automated penny-drop KYC.
3. **Verify Container & PgBouncer on a Host with Docker/PostgreSQL:**
   - `docker build -t harbouros:local . && docker run --rm --entrypoint sh harbouros:local -c 'test ! -e .aistudio && test ! -e docs/internal && test ! -e tests && test ! -e node_modules/tsx && test -z "$(find dist -name \"*.map\")"'`
   - `bash scripts/ci-pgbouncer.sh`
4. **Run First Migration & Bootstrap Initial Super-Admin:**
   - `DATABASE_PLATFORM_URL="$DATABASE_MIGRATION_URL" RLS_PLATFORM_MODE=owner npm run migrate`
   - `DATABASE_PLATFORM_URL="$DATABASE_PLATFORM_URL" npm run admin:bootstrap -- --phone +91XXXXXXXXXX --name "<Commissioner Name>"`
5. **Register External Webhooks & Bank Formats:** Point Razorpay dashboard webhooks to `https://<host>/api/v1/webhooks/payments/razorpay` (using `PAYMENTS_WEBHOOK_SECRET`), configure nodal bank callbacks to `/api/v1/webhooks/bank-nodal` (using `BANK_NODAL_WEBHOOK_SECRET`), and run a ₹1 test payout file (`FEDERAL_BANK`, `SBI_CINB`, or `RAZORPAYX`) with the harbour's actual corporate banking portal.
6. **Complete Statutory & Harbour Onboarding:** Confirm MSG91 DLT sender ID/template approval, complete Kerala Act 16 legal sign-off (`docs/LEGAL_REVIEW.md`) if deviating from Mode A (`FIXED_SAAS_ONLY`), and verify beneficiary bank accounts via penny-drop or two-operator KYC before the first live auction morning.

