# HarbourOS — Go Production Operations Runbook (`docs/RUNBOOK.md`)

This runbook covers day-0 provisioning through day-2 incident recovery for the **Go 1.24 distroless deployment** (`harbouros-api`, `harbouros-worker`, `harbourctl`) on Cloud Run + Cloud SQL for PostgreSQL 16.

---

## 1. Fresh Deploy & Cloud SQL Provisioning

### 1.1 Database Roles (`RLS_PLATFORM_MODE=owner` on Cloud SQL / RDS)
HarbourOS enforces strict separation between two non-superuser database roles:

| Role | Privileges | Env Var | Purpose |
| :--- | :--- | :--- | :--- |
| `harbour_app` | `LOGIN, NOBYPASSRLS, NOCREATEDB, NOCREATEROLE` | `DATABASE_URL` | All tenant API transactions via PgBouncer (`pool_mode=transaction`). Strictly isolated by `FORCE ROW LEVEL SECURITY` using transaction-local `app.tenant_id`. |
| `harbour_platform` | `LOGIN, NOBYPASSRLS` + table owner (`owner` mode) | `DATABASE_PLATFORM_URL` | Pre-auth OTP lookups, refresh tokens, `harbouros-worker` outbox loops, `harbourctl` migrations, and cross-tenant platform governance. |

### 1.2 Required Secret Manager Secrets (13 Distinct Secrets)
Every symmetric secret must be cryptographically distinct (`>= 32` random bytes). `harbouros-api`, `harbouros-worker`, and `harbourctl check-config` fail closed on boot if any secret is missing, short, or reused across purposes:
1. `harbouros-database-app-url` (`DATABASE_URL` — `harbour_app` via PgBouncer/pooler)
2. `harbouros-database-platform-url` (`DATABASE_PLATFORM_URL` — `harbour_platform` direct)
3. `harbouros-jwt-access-secret` (`JWT_ACCESS_SECRET` — HS256 JWT signing only)
4. `harbouros-qr-hmac-secret` (`QR_HMAC_SECRET` — lot & gate-pass QR HMAC only)
5. `harbouros-payments-webhook-secret` (`PAYMENTS_WEBHOOK_SECRET` — Razorpay webhook HMAC)
6. `harbouros-bank-nodal-webhook-secret` (`BANK_NODAL_WEBHOOK_SECRET` — Bank Nodal webhook HMAC)
7. `harbouros-app-encryption-key` (`APP_ENCRYPTION_KEY` — AES-256-GCM bank account vault)
8. `harbouros-razorpay-key-id` (`RAZORPAY_KEY_ID`)
9. `harbouros-razorpay-key-secret` (`RAZORPAY_KEY_SECRET`)
10. `harbouros-msg91-auth-key` (`MSG91_AUTH_KEY`)
11. `harbouros-msg91-otp-template-id` (`MSG91_OTP_TEMPLATE_ID`)
12. `harbouros-msg91-lot-sold-template-id` (`MSG91_LOT_SOLD_TEMPLATE_ID`)
13. `harbouros-msg91-payout-ready-template-id` (`MSG91_PAYOUT_READY_TEMPLATE_ID`)

### 1.3 Validate Manifests & Build Distroless Image
```bash
npm run check:deploy   # Validates Dockerfile, Cloud Run YAMLs, and boots Go harbourctl check-config
docker build -t asia-south1-docker.pkg.dev/${GCP_PROJECT_ID}/harbouros/harbouros:${GIT_SHA} .
docker push asia-south1-docker.pkg.dev/${GCP_PROJECT_ID}/harbouros/harbouros:${GIT_SHA}
```

---

## 2. Database Migration & Owner-RLS Setup (`harbourctl migrate`)

Run migrations **before** shifting Cloud Run traffic to a new revision. Migrations (`db/migrations/001`–`020`) are strictly forward-only and immutable.

```bash
# 1. Apply all pending SQL migrations (idempotent)
DATABASE_PLATFORM_URL="postgres://harbour_platform:${PLATFORM_PASS}@${DB_HOST}:5432/harbouros?sslmode=require" \
DATABASE_URL="postgres://harbour_app:${APP_PASS}@${DB_HOST}:5432/harbouros?sslmode=require" \
  /usr/local/bin/harbourctl migrate --dir /app/db/migrations

# 2. On managed PostgreSQL (Cloud SQL / RDS without BYPASSRLS), apply owner-RLS mode once
DATABASE_PLATFORM_URL="postgres://harbour_platform:${PLATFORM_PASS}@${DB_HOST}:5432/harbouros?sslmode=require" \
DATABASE_URL="postgres://harbour_app:${APP_PASS}@${DB_HOST}:5432/harbouros?sslmode=require" \
  /usr/local/bin/harbourctl apply-owner-rls
```

---

## 3. Initial Super-Admin Bootstrap (`harbourctl admin-bootstrap`)

Production starts with zero users and `DEMO_MODE=false` (`404` on all demo endpoints). Bootstrap the first `SUPER_ADMIN` immediately after migrating a fresh database:

```bash
DATABASE_PLATFORM_URL="postgres://harbour_platform:${PLATFORM_PASS}@${DB_HOST}:5432/harbouros?sslmode=require" \
DATABASE_URL="postgres://harbour_app:${APP_PASS}@${DB_HOST}:5432/harbouros?sslmode=require" \
  /usr/local/bin/harbourctl admin-bootstrap \
    --phone "+919847000001" \
    --name "Harbour Commissioner" \
    --pin "<6-digit-supervisor-pin>"
```
- Safe to re-run with the same `--phone` (idempotent).
- Refuses to create a second `SUPER_ADMIN` unless `--force-additional` is explicitly passed.
- Records an immutable `SUPER_ADMIN_BOOTSTRAPPED` audit entry.

After login via OTP, create the first harbour tenant via `POST /api/v1/tenants` (or Platform Admin UI), provision the harbour's `HARBOUR_ADMIN`, `ACCOUNTANT`, `WEIGHING_OPERATOR`, `INSPECTOR`, and `LICENSED_AUCTIONEER` accounts, and register vessels, fishermen, species, buyers, and active Act 16 §5 auctioneer licences.

---

## 4. External Provider Setup

### 4.1 MSG91 & TRAI DLT SMS Templates
1. Register Principal Entity (PE) and Sender ID (`HARBOS` or harbour-approved header) on the TRAI DLT portal.
2. Register and approve templates for `OTP_LOGIN`, `LOT_SOLD`, `PAYOUT_READY` (English and Malayalam Unicode variants).
3. Populate `MSG91_AUTH_KEY`, `MSG91_OTP_TEMPLATE_ID`, `MSG91_LOT_SOLD_TEMPLATE_ID`, and `MSG91_PAYOUT_READY_TEMPLATE_ID` in Secret Manager.
4. Register tenant-specific DLT templates via `POST /api/v1/notifications/templates`.
5. **Safety Guarantee:** `harbouros-worker` sends `OTP_LOGIN` strictly via MSG91's OTP API and all other codes via MSG91 Flow with their registered DLT template ID. Any unregistered template code is moved directly to `DEAD_LETTER` and is **never** sent via the OTP template. Monitor `harbouros_outbox_dead_letter_count` in Prometheus (`deploy/prometheus-alerts.yaml`).

### 4.2 Razorpay & Bank Nodal Webhooks
1. Configure Razorpay webhook endpoint `POST https://<host>/api/v1/webhooks/payments/razorpay` with secret matching `PAYMENTS_WEBHOOK_SECRET` (events: `payment.captured`, `payment.failed`).
2. Configure Bank Nodal webhook endpoint `POST https://<host>/api/v1/webhooks/bank-nodal` with secret matching `BANK_NODAL_WEBHOOK_SECRET`.
3. Both endpoints verify `X-Razorpay-Signature` / `X-Bank-Nodal-Signature` using constant-time HMAC-SHA256 (`crypto/hmac.Equal`) and deduplicate replays via `payments.webhook_events`.

### 4.3 Beneficiary Bank Account KYC
1. Register beneficiary bank accounts (`POST /api/v1/beneficiaries/bank-accounts`) — account numbers are encrypted immediately with AES-256-GCM (`APP_ENCRYPTION_KEY`) bound to `tenantId:beneficiaryKind:beneficiaryId`.
2. A **second** operator must verify KYC (`POST /api/v1/beneficiaries/bank-accounts/{id}/verify-manual`) before the beneficiary is eligible for any payout batch. Same-operator self-verification is rejected (`403`).

---

## 5. Handling Failed Payouts & Compensating Journals

1. Generate the payout batch (`POST /api/v1/payout-batches`), then download the bank upload file (`GET /api/v1/payout-batches/{batchId}/export?format=NEFT_CSV` or `NPCI_NACH`).
2. Upload the file to the harbour's bank portal and download the bank's reverse-feed settlement report.
3. Submit per-item outcomes (`POST /api/v1/payout-batches/{batchId}/reconcile-items`):
   - `PAID` items record the bank UTR (`bankUtr`).
   - `FAILED` items **automatically post a balanced `PAYOUT_REVERSAL` compensating journal** in the same PostgreSQL transaction, restoring the beneficiary's payable balance so the fisher/auctioneer can be re-paid in the next batch after updating their bank details.
4. Original ledger entries are never mutated or deleted (enforced by database `BEFORE UPDATE OR DELETE` triggers).

---

## 6. End-of-Day Harbour Close & Ledger Integrity

1. **Close Auction Sessions:** Close every floor session (`POST /api/v1/auction/sessions/{sessionId}/close`). Any remaining open/partially sold boxes transition to `UNSOLD` and are summarised with carry-over or return-to-fisher disposition per tenant policy.
2. **Issue GST Documents & GSTR-1:** Issue Tax Invoices (buyer fee + CGST/SGST or IGST) and Bills of Supply (fish sales) via `POST /api/v1/gst-documents/from-allocation/{allocationId}`. At month-end, export GSTR-1 CSV (`GET /api/v1/gst-documents/gstr1?billingMonth=YYYY-MM`).
3. **Verify SHA-256 Ledger Chain:**
   ```bash
   /usr/local/bin/harbourctl verify-ledger --tenant "<tenant-id>"
   ```
   Confirm `"verified": true` and archive the daily `headHash` externally. Exit code `2` indicates chain tampering and triggers immediate incident escalation.
4. **Tenant Offboarding / Full Data Export:**
   ```bash
   /usr/local/bin/harbourctl export-data --tenant "<tenant-id>" > tenant-archive.json
   ```
5. **Cloud Run Rollback (if needed):**
   ```bash
   gcloud run revisions list --service=harbouros-web --region=asia-south1
   gcloud run services update-traffic harbouros-web --region=asia-south1 --to-revisions="<PREVIOUS_REVISION>=100"
   ```

---

## 7. Cloud SQL Backup & PITR Restore Drill (Monthly)

1. Verify automated daily backups and Point-in-Time Recovery (PITR) write-ahead logs are enabled on the Cloud SQL PostgreSQL 16 instance (`retention >= 30 days`).
2. Clone the production instance to a temporary isolated drill instance at a chosen timestamp (`gcloud sql instances clone prod-instance drill-restore-$(date +%Y%m%d) --point-in-time=<RFC3339>`).
3. Run `harbourctl verify-ledger --tenant <tenant-id>` against the restored instance and verify `"verified": true` plus expected row counts across `auction.lots`, `auction.allocations`, `ledger.journals`, and `ledger.gst_documents`.
4. Confirm `harbour_app` RLS isolation (`SELECT count(*) FROM core.tenants;` returns `0` without `app.tenant_id` set).
5. Record the RTO/RPO timing in the operations log and delete the temporary drill instance.
