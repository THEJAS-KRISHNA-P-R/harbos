# HarbourOS Operator Access Control (`docs/OPERATOR_ACCESS.md`)

**Policy Decision:** HarbourOS deliberately implements **time-boxed, tenant-approved, immediately revocable operator access grants** (`core.access_grants`) with **NO emergency override and NO break-glass path**.

---

## 1. Threat Model

Harbour management societies (HMS), co-operative societies, and statutory auditors must be able to verify that the SaaS vendor (`SUPER_ADMIN`) **cannot** silently read harbour books, alter lot weights, modify bank accounts, or post ledger entries on its own.

Threats addressed:
1. **Unilateral vendor reads/writes:** A compromised or careless `SUPER_ADMIN` session attempting to read or mutate tenant records without harbour consent.
2. **Scope creep / read-to-write escalation:** Using a troubleshooting read grant (`DATA_READ`) to mutate master data, lots, or ledger records.
3. **Self-approval or stale approvals:** A requester approving their own grant, or an approval remaining valid after a session ends or an admin revokes it.
4. **Cross-tenant grant reuse:** Holding a grant on Harbour A and calling `/api/v1/tenants/{harbourB}/export` or another tenant's records.
5. **Hidden vendor activity:** An operator acting inside a harbour without the harbour knowing who entered, why, or what changed.

Residual risks (explicitly documented):
- The Go API holds a `harbour_platform` credential for cross-tenant platform tasks (outbox, auth OTP, tenant lifecycle, anchor job, grant lookup). See `docs/SECURITY_OVERVIEW.md` and `docs/DB.md` for the full platform blast-radius analysis.
- Database infrastructure administrators with `harbour_owner` or cloud-provider root access operate outside application-level RLS.

---

## 2. What the SaaS Operator (`SUPER_ADMIN`) Can and Cannot Do

### Always Allowed Without a Grant (`GrantScope: NONE`)
- View aggregate tenant registry counts (`GET /api/v1/tenants`) — no names/phones/ledger rows of fishermen or buyers.
- Provision, suspend, reactivate, or offboard a tenant (`POST /api/v1/tenants*`).
- Manage SaaS platform subscriptions and invoices (`GET/POST/PATCH /api/v1/saas/*`).
- View schema migrations (`GET /api/v1/governance/migrations` returns `core.schema_migrations` only; `journalBalanceAudit` is omitted unless holding `DATA_READ`).
- View aggregate cross-harbour benchmarks (`GET /api/v1/benchmarks/harbours`).
- Submit an access grant request (`POST /api/v1/access-grants`) and view their own requests (`GET /api/v1/access-grants/mine`).
- Switch active tenant shell context (`POST /api/v1/auth/tenant-switch`); `GET /api/v1/bootstrap` returns shell metadata only (`operatorAccessRequired: true`) until a `DATA_READ` grant is active.
- **Narrow onboarding exception:** Create the **first** `HARBOUR_ADMIN` for a newly provisioned tenant (`POST /api/v1/tenants/{tenantId}/users`) **only** when that tenant has zero active `HARBOUR_ADMIN` accounts. Once at least one active `HARBOUR_ADMIN` exists, `MASTERDATA_WRITE` is strictly required.

### Blocked (`403 Forbidden`) Without an Active Tenant-Approved Grant
Every tenant-data route classified in `backend/internal/rbac/rbac.go` and `docs/AUTHZ.md` requires a matching, active, unexpired grant:

| Grant Scope | Permits | Never Permits |
| :--- | :--- | :--- |
| `DATA_READ` | Tenant exports, master data reads, lots, ledger verify/journals, reports, GSTR-1, audit archive, `journalBalanceAudit` | Any write (`POST`/`PATCH`/`PUT`/`DELETE`) |
| `MASTERDATA_WRITE` | Species, fishermen, vessels, buyers, co-op societies, auctioneer licences, operators (post-onboarding), templates, trawl-ban windows | Lot mutations or ledger/payout/bank writes |
| `LOT_WRITE` | Weigh, inspect, void request/approve, withdraw, weight correction, reprint, offline sync commands | Master data or ledger/payout/bank writes |
| `LEDGER_WRITE` | Auction floor mutations, hammer allocations, reversals, bank accounts, payout batches, payment intents, buyer receipts, bonus releases, GST documents, webhook reprocess | Separate from `DATA_READ`; requires explicit grant approval |

---

## 3. Approval, Visibility & Revocation Workflow

1. **Request (`SUPER_ADMIN`):** Submits `tenantId`, single `scope`, `reason` (>= 20 chars), and optional `ticketRef` via `POST /api/v1/access-grants`.
2. **Notification:** All active `HARBOUR_ADMIN` users of that tenant receive outbox alerts via **SMS and WhatsApp** (`OPERATOR_ACCESS_REQUESTED`).
3. **Step-Up Approval (`HARBOUR_ADMIN` only):**
   - Requests a fresh OTP (`POST /api/v1/access-grants/{grantId}/step-up-otp`).
   - Approves or denies via `POST /api/v1/access-grants/{grantId}/decision` with duration `1–60` minutes.
   - Step-up OTP must be `< 5 minutes` old and single-use (consumed atomically via `VerifyStepUpOTP`).
4. **Live Enforcement (Zero JWT / Zero Cache):**
   - Access grants are **never** stored in JWTs or in-memory caches.
   - Every request calls `CheckActiveGrant` live against PostgreSQL inside `guarded()` (`backend/internal/httpserver/server.go`).
   - Database-level backstop: Migration `028_operator_access_grants.sql` installs `RESTRICTIVE` RLS policies on 13 tenant tables for `harbour_app` when `app.actor_role = 'SUPER_ADMIN'`.
5. **What the Harbour Sees:**
   - A **persistent warning banner** (`ActiveGrantBanner`) appears for **all tenant users** (via `GET /api/v1/access-grants/active-banner`) showing scope, operator name, and live countdown.
   - Every action executed under a grant records `core.audit_logs.grant_id` (`ledger.journals` and `ledger.entries` schemas are untouched).
   - `HARBOUR_ADMIN` views full grant history and every audited action in **Harbour Admin → Audit → Operator Access Grants**.
6. **Immediate Revocation:** `POST /api/v1/access-grants/{grantId}/revoke` sets `status = 'REVOKED'`. The vendor's very next HTTP request returns `403 Forbidden`.

---

## 4. Database-Enforced Invariants (`db/migrations/028_operator_access_grants.sql`)

- `ENABLE ROW LEVEL SECURITY` + `FORCE ROW LEVEL SECURITY` on `core.access_grants` (owned by `harbour_owner`).
- `CHECK (approved_by IS NULL OR approved_by <> requested_by)` — blocks self-approval.
- `CHECK (expires_at IS NULL OR expires_at <= approved_at + interval '60 minutes')` — hard 60-minute cap.
- Partial unique index `idx_access_grants_one_active` — at most one `ACTIVE` grant per `(tenant_id, requested_by, scope)`.
- Trigger `trg_access_grants_enforce`:
  - Approver/revoker must be an active, non-erased `HARBOUR_ADMIN` belonging to the **same `tenant_id`**.
  - Once `ACTIVE`, `scope`, `requested_by`, `approved_by`, `approved_at`, `expires_at`, and `tenant_id` are immutable (only `REVOKED` or `EXPIRED` transition allowed).

---

## 5. Deliberate Decision: No Emergency Override / Break-Glass

HarbourOS **does not include** any vendor override, break-glass key, or support impersonation flag. Even during an outage or billing dispute, the SaaS vendor cannot access or modify a harbour's ledger, lots, bank accounts, or master data unless a harbour administrator explicitly approves a time-boxed grant with a fresh step-up OTP.

- **Trade-off accepted:** If every `HARBOUR_ADMIN` at a harbour is simultaneously unreachable during a tenant-specific data incident, vendor staff cannot intervene directly until the harbour designates or reaches an authorized administrator. That operational friction is intentional to preserve the statutory independence of the harbour's books.

---

## 6. Customer-Facing Legal Statement

> **Vendor Access Statement (HarbourOS v1.0):** HarbourOS enforces tenant-approved, time-boxed operator access grants (`max 60 minutes`) with step-up OTP verification by an authorized Harbour Administrator and immediate revocation effective on the next request. There is no emergency override or break-glass mechanism in the application. Every read or write performed under an active grant is visible in real time to harbour staff and recorded in the tenant's audit log with the approving grant ID. As disclosed in `docs/SECURITY_OVERVIEW.md`, the application backend holds a restricted `harbour_platform` database role solely for platform operations (authentication, outbox dispatch, anchoring, and tenant lifecycle), which does not own database tables and cannot alter or delete ledger journals or entries.

---

## 7. Verification Status

- Unit/drift checks: `backend/internal/rbac/authz_drift_test.go` (`TestAuthzDocsDrift`, `TestSuperAdminTenantRoutesRequireGrantScope`) — `UNVERIFIED` in this sandbox (no `go` toolchain).
- PG16 integration tests: `backend/internal/httpserver/operator_access_test.go` and `backend/internal/testdb/operator_access_pg16_test.go` — `UNVERIFIED` in this sandbox (no `go`/`psql`).
- Frontend helper unit tests: `tests/unit/operator-access.test.ts` — verified via `npx tsx --test`.
