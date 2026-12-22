# HarbourOS Security Overview (`docs/SECURITY_OVERVIEW.md`)

Prepared for **Harbour Management Society IT, Security, and Legal Counsel**. For vulnerability disclosure, see [`SECURITY.md`](../SECURITY.md).

---

## 1. Multi-Tenant Isolation & PostgreSQL Roles

HarbourOS enforces tenant isolation in PostgreSQL 16 with **three strictly separated database roles** (full matrix in `docs/DB.md`):

| Role | Used By | Privileges & Guarantees |
| :--- | :--- | :--- |
| `harbour_owner` | **One-shot migration job only** (`harbourctl migrate`) | Owns all tables/triggers/policies across the 6 schemas (`core`, `harbour`, `auction`, `ledger`, `sync`, `payments`). Never held by the API or worker. |
| `harbour_app` | Runtime API tenant-scoped queries (`Pools.WithTenant`) | `NOBYPASSRLS`. Subject to `ENABLE` + `FORCE ROW LEVEL SECURITY` using transaction-local `set_config('app.tenant_id', $1, true)` (PgBouncer transaction-pool safe). |
| `harbour_platform` | Cross-tenant platform operations (`Pools.WithPlatform`) | Non-superuser, **owns zero objects**, no DDL/`TRIGGER`/`GRANT OPTION`, cannot `UPDATE`/`DELETE`/`TRUNCATE` `ledger.journals` or `ledger.entries`. |

## 2. Vendor Operator Access Control (No Break-Glass)

- By default, the SaaS vendor (`SUPER_ADMIN`) **cannot** read or modify any harbour's lots, master data, bank accounts, or statutory ledger.
- Temporary access requires a **time-boxed grant** (`max 60 minutes`) stored in `core.access_grants` (migration `028_operator_access_grants.sql`):
  - Single scope only: `DATA_READ`, `MASTERDATA_WRITE`, `LOT_WRITE`, or `LEDGER_WRITE` (`DATA_READ` never grants writes).
  - Requires fresh (`< 5m`), single-use **step-up OTP** from a same-tenant active `HARBOUR_ADMIN`.
  - DB prevents self-approval, cross-tenant approval, non-admin approval, extending an active grant, or concurrent active duplicate grants.
  - Checked live in PostgreSQL on every request (never in JWTs, never cached); revocation takes effect on the **very next request**.
  - Backed by `RESTRICTIVE` RLS policies on 13 tenant tables for `harbour_app`.
  - Persistent warning banner shown to **all tenant users** while active; every action records `core.audit_logs.grant_id`.
- **No emergency override / break-glass exists.** See `docs/OPERATOR_ACCESS.md` for the customer-facing legal statement.

## 3. Append-Only Double-Entry Ledger & Tamper Detection

- All monetary values are integer INR paise (`BIGINT`); zero floating-point arithmetic.
- `ledger.journals` and `ledger.entries` are **append-only** (privileges revoked + append-only triggers). Corrections happen strictly via dual-control compensating reversal journals.
- Every entry participates in a **SHA-256 hash chain** (`prev_row_hash -> row_hash`).
- **External Anchoring:** `harbourctl anchor-ledger` signs each tenant's ledger head with **Ed25519** and pushes it to an external retention-locked bucket.
- **Tamper Detection Window:** Up to **1 hour** (hourly anchor interval) between anchor runs, verified nightly by `harbourctl verify-ledger --all-tenants --require-anchor`.

## 4. Application Security Controls

- **Authentication & OTP:** Phone OTP login (`POST /api/v1/auth/otp/request` returns generic `200` with equalized timing >= 80 ms to prevent enumeration). `VerifyOTP` and `VerifyStepUpOTP` serialize attempts with `pg_advisory_xact_lock` + `FOR UPDATE` (5-attempt lockout).
- **Encryption:** Sensitive beneficiary bank account fields encrypted at rest using `APP_ENCRYPTION_KEY` (`AES-256-GCM`); TLS terminated at ingress/load balancer (HSTS header set in production).
- **Security Headers:** `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy`, `Permissions-Policy`, `Cross-Origin-Resource-Policy: same-origin`, strict `Content-Security-Policy`, `Cache-Control: no-store` on `/api/*`.
- **Authorization Matrix:** Default-deny RBAC in `backend/internal/rbac/rbac.go` synced with `docs/AUTHZ.md` (164 routes) and drift-tested in `authz_drift_test.go`.
- **PII-Free Logging:** Structured `slog` logs omit OTP codes, JWTs, secrets, and bank account numbers.
- **DPDP Export & Erasure:** Self-service user data export (`GET /api/v1/privacy/export`) and erasure request (`POST /api/v1/privacy/erase`); statutory ledger entries retain anonymized entity IDs to preserve Act 16 auditability.

## 5. Honest Limitations & Platform Blast Radius

1. **`harbour_platform` Blast Radius (`docs/DB.md`):** Because the API process holds `harbour_platform` for cross-tenant platform paths (OTP verification, outbox, anchoring, access-grant lookup, tenant export), a remote-code execution or full compromise of the API server could read cross-tenant non-ledger rows or forge non-ledger records until detected by reconciliation (`GET /api/v1/payments/reconciliation`) and external anchor checks. It still cannot `UPDATE`/`DELETE`/`TRUNCATE` `ledger.journals` or `ledger.entries` or disable triggers.
2. **Infrastructure Root / Cloud Admin:** Cloud project owners and PostgreSQL superusers operate below application RLS and can modify storage or restore snapshots (mitigated by external Ed25519 anchoring to a separate retention-locked account/bucket).
3. **Unverified Tooling in Sandbox:** Go tests, PG16 RLS tests, Docker build, `govulncheck`, `golangci-lint`, `gitleaks`, and Playwright have **not** been executed in this build environment — see `PILOT_READINESS.md` for exact `UNVERIFIED` gates.
4. **Pending External Decisions:** Production SMS/WhatsApp provider (`OPEN-07`), bank nodal rails (`OPEN-08`), managed PG16 PITR (`OPEN-14`), legal counsel confirmation on statutory Annexure layout (`OPEN-10`), and security contact address (`SECURITY.md` / `OPEN-15`).
