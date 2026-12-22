# HarbourOS Pilot Readiness Checklist (`PILOT_READINESS.md`)

Strict honest readiness assessment for launching a live pilot harbour. Every item is marked `READY`, `NOT READY`, or `UNVERIFIED` based on actual evidence in this repository.

| Area | Status | Evidence / Blocker |
| :--- | :--- | :--- |
| Multi-tenant RLS & 3-role DB split (`harbour_owner`, `harbour_platform`, `harbour_app`) | `UNVERIFIED` | Migrations `001`–`028` pass static `scripts/check-migrations.ts`; live PostgreSQL 16 execution not available in this sandbox. Run `scripts/verify-all.sh`. |
| Append-only ledger & SHA-256 hash chain + Ed25519 anchoring | `UNVERIFIED` | Code & tests exist (`backend/internal/anchoring`, `harbourctl anchor-ledger` / `verify-ledger`); requires PG16 + real object-lock bucket (`OPEN-14`) to verify. |
| Operator access grants (time-boxed, step-up OTP, no break-glass) | `UNVERIFIED` | Migration `028`, `rbac.go`, `access_grants_routes.go`, UI panels, EN/ML i18n, and `tests/unit/operator-access.test.ts` implemented; Go + PG16 tests (`operator_access_test.go`, `operator_access_pg16_test.go`) need execution outside sandbox. |
| Authorization matrix drift check (`docs/AUTHZ.md`) | `UNVERIFIED` | Regenerated directly from `rbac.go` (164 routes with `Grant Scope` column); `go test ./internal/rbac` not runnable in sandbox. |
| Bilingual EN/ML UI & parity | `READY` (with review caveat) | 100% EN/ML key parity verified by `scripts/check-i18n.ts`; Malayalam strings carry `// NEEDS-NATIVE-REVIEW` (`OPEN-06`). |
| Frontend TypeScript, build & unit tests | `READY` | Checked locally with `npx tsx --test tests/unit/*.test.ts`, `compile_applet`, and `lint_applet`. |
| `harbourctl demo-seed` & Section 22 sample export | `UNVERIFIED` | Implemented in `backend/cmd/harbourctl/demoseed.go` with `APP_ENV` and empty-DB guards; runtime execution & Playwright screenshots pending outside sandbox. |
| Masterdata CSV dry-run import (incl. `licences`) | `UNVERIFIED` | Implemented in `backend/internal/httpserver/frontend_helpers.go`; Go test written in `operator_access_test.go` (`UNVERIFIED` without `go`). |
| Static security & supply-chain scans (`govulncheck`, `golangci-lint`, `gitleaks`) | `UNVERIFIED` | Binaries not installed in sandbox. Run via CI / `scripts/verify-all.sh`. Regex PII/secret scan executed locally (see final report). |
| Production SMS / WhatsApp DLT templates (`OPEN-07`) | `NOT READY` | Real vendor credentials, sender ID, and DLT template approvals must be configured before pilot. |
| Bank nodal settlement & payout file spec (`OPEN-08`, `OPEN-19`) | `NOT READY` | Pilot harbour bank format and nodal account integration pending MOU. |
| Legal counsel sign-off on s.22 Annexure & Modes B/C (`OPEN-02`, `OPEN-03`, `OPEN-10`, `OPEN-18`) | `NOT READY` | Stay strictly on Mode A (`FIXED_SAAS_ONLY`) until written sign-off is obtained. |
| Managed PostgreSQL 16 + PITR + restore drill (`OPEN-14`) | `NOT READY` | Infrastructure must be provisioned with WAL PITR and monthly restore drill executed. |
| Hosting, domain, TLS & security contact (`OPEN-13`, `OPEN-15`, `SECURITY.md`) | `NOT READY` | Final hosting target, domain, TLS, and monitored security email TBD. |
| Commission policy mutation API (`POST /api/v1/policies`) | `NOT READY` | Currently a stub in `frontend_routes.go:2368`; listed under "Not in v1.0" in `README.md`. |
| Software licence / IP notice (`OPEN-16`) | `NOT READY` | Placeholder in `LICENSE` must be finalized by owner/legal. |

**Overall Pilot Verdict:** `NOT READY` for live production money until all `NOT READY` external/legal/infra blockers above are signed off and all `UNVERIFIED` Go/PG16/Docker/Playwright gates pass in CI (`scripts/verify-all.sh`).
