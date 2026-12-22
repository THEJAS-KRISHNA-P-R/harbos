# HarbourOS

Multi-tenant statutory auction clearing and settlement ledger for Kerala marine fishing harbours, landing centres, and fish markets (Kerala Act 16 of 2021).

> **Evaluation Status:** See [`PILOT_READINESS.md`](./PILOT_READINESS.md) for what is verified, unverified in this sandbox, and pending external/legal sign-off.

---

## Architecture (2-Minute Overview)

```text
  [Dockside PWA (React/Vite, EN/ML)]
                  │ HTTPS + Bearer JWT + SSE
                  ▼
  ┌────────────────────────────────────────────┐
  │  harbouros-api (single Go binary, :8080)   │
  │  - RBAC default-deny (164 routes)          │
  │  - Operator Access Grants (no break-glass) │
  │  - Serves compiled SPA static assets       │
  └──────────┬──────────────────────┬──────────┘
             │ harbour_app          │ harbour_platform
             │ (NOBYPASSRLS)        │ (non-owner, no ledger DDL/UPD/DEL)
             ▼                      ▼
  ┌────────────────────────────────────────────┐     ┌─────────────────────────┐
  │  PostgreSQL 16 (6 schemas, FORCE RLS)      │◄────│ harbourctl migrate      │
  │  - Integer-paise double-entry ledger       │     │ (harbour_owner ONLY)    │
  │  - Append-only SHA-256 hash chain          │     └─────────────────────────┘
  └──────────────────────┬─────────────────────┘
                         │ hourly
                         ▼
  ┌────────────────────────────────────────────┐
  │ harbourctl anchor-ledger (Ed25519 signed)  │──► Retention-locked bucket
  │ harbourctl verify-ledger (nightly check)   │
  └────────────────────────────────────────────┘
```

*(During local development only, `server.ts` provides a Vite dev gateway; production images run the single Go binary with no Node.js runtime.)*

## Key Guarantees & Documentation

- **Operator Access (No Break-Glass):** Time-boxed (`<= 60m`), step-up OTP tenant-approved grants with immediate revocation and persistent UI banner — [`docs/OPERATOR_ACCESS.md`](./docs/OPERATOR_ACCESS.md)
- **2-Minute Evaluation Demo & Section 22 Sample Export:** [`docs/DEMO.md`](./docs/DEMO.md)
- **Authorization Matrix (164 routes + Grant Scopes):** [`docs/AUTHZ.md`](./docs/AUTHZ.md)
- **Database Roles & RLS:** [`docs/DB.md`](./docs/DB.md)
- **Statutory Compliance & `OPEN-01`–`OPEN-20`:** [`docs/LEGAL_REVIEW.md`](./docs/LEGAL_REVIEW.md)
- **Harbour Onboarding Runbook:** [`docs/ONBOARDING.md`](./docs/ONBOARDING.md)
- **Operations, Alerts & Incident Runbooks:** [`docs/OPERATIONS.md`](./docs/OPERATIONS.md)
- **Security Overview & Vulnerability Policy:** [`docs/SECURITY_OVERVIEW.md`](./docs/SECURITY_OVERVIEW.md) | [`SECURITY.md`](./SECURITY.md)

## Quick Start (Local Demo)

```bash
# 1. Run static checks & frontend unit tests
npm run check:fast

# 2. Migrate & seed a synthetic harbour (requires Go + PG16; refuses production/staging)
harbourctl migrate
harbourctl demo-seed

# 3. Run full verification suite (requires Go, PG16, Docker, Playwright)
bash scripts/verify-all.sh
```

## Not in v1.0

- **Emergency break-glass / vendor override:** Deliberately excluded (`docs/OPERATOR_ACCESS.md`).
- **Dynamic policy creation API:** `POST /api/v1/policies` is currently a stub (`backend/internal/httpserver/frontend_routes.go:2368`); commission policy changes happen via governed DB migration.
- **Automated `APP_ENCRYPTION_KEY` re-encryption CLI:** Manual offline re-keying required on key rotation.
- **Automated Razorpay Settlements API pull:** Reconciliation checks DB webhooks vs ledger (`backend/internal/modules/payments/reconcile.go`), not upstream settlement reports.
- **CSV import for `coop-societies`:** Supported for `species`, `fishermen`, `vessels`, `buyers`, and `licences`.
- **Harbour-scoped anonymized benchmarking for `HARBOUR_ADMIN`:** Tracked in `docs/BACKLOG.md`.
- **Multi-currency export ledger:** Core ledger is strictly integer `INR` paise (`OPEN-11`).
- **Commercial Modes B & C enabled by default:** Locked behind `legal_signoff_ref` and `legal_signoff_date` (`OPEN-02` / `OPEN-18`).

## Claims-Audit Table

Every factual claim in this README maps directly to a file or test in the repository:

| Claim | Backing File / Test |
| :--- | :--- |
| Production runs a single Go binary serving API & SPA | `Dockerfile`, `backend/cmd/api`, `backend/internal/httpserver/server.go` |
| 164 default-deny RBAC routes with `GrantScope` | `backend/internal/rbac/rbac.go`, `docs/AUTHZ.md`, `backend/internal/rbac/authz_drift_test.go` |
| Time-boxed operator access grants (`<= 60m`), no break-glass | `db/migrations/028_operator_access_grants.sql`, `backend/internal/modules/grants/service.go`, `backend/internal/httpserver/operator_access_test.go` |
| Persistent active-grant banner & EN/ML UI | `src/web/app/components/ActiveGrantBanner.tsx`, `src/web/i18n/en.json`, `src/web/i18n/ml.json`, `tests/unit/operator-access.test.ts` |
| 3-role DB split (`harbour_owner`, `harbour_platform`, `harbour_app`) | `db/migrations/022_*`–`028_*`, `docs/DB.md`, `scripts/check-migrations.ts` |
| Append-only SHA-256 ledger + Ed25519 external anchoring | `backend/internal/anchoring/`, `backend/cmd/harbourctl/main.go`, `deploy/prometheus-alerts.yaml` |
| Synthetic demo seeder refusing `production`/`staging` and non-empty DB | `backend/cmd/harbourctl/demoseed.go` |
| `licences` CSV dry-run validation (Act 16 s.5 1-year rule) | `backend/internal/httpserver/frontend_helpers.go`, `backend/internal/httpserver/operator_access_test.go` |
| Full verification script with named steps | `scripts/verify-all.sh` |
