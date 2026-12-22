# HarbourOS Engineering Backlog (`docs/BACKLOG.md`)

Items explicitly tracked outside the core ledger pass (with implementation status and verification notes).

---

## 1. Payment-to-Ledger Reconciliation Job (Mitigates Compromised `harbour_platform`)
- **Status:** **IMPLEMENTED in Phase 2** (`payments.reconciliation_runs`, `backend/internal/modules/payments/reconcile.go`, worker sweep advisory lock `0x4841524200010003`, `GET /api/v1/payments/reconciliation`, Prometheus discrepancy metrics).
- **Remaining follow-up:** Periodic out-of-band fetch against the upstream Razorpay Settlements API remains future work.
- **PG16 Verification:** `UNVERIFIED` locally (run `TestPhase2_ReconciliationDetectsForgedReceipt` via `scripts/verify-all.sh`).

## 2. Adopt Generic `core.idempotency_keys` on Payout, Receipt & Reversal Endpoints
- **Status:** **IMPLEMENTED in Phase 2** (`backend/internal/modules/common/idempotency.go`, `harbour_app` grants in migration `027_phase2_hardening.sql`). Enforced on:
  - `POST /api/v1/payout-batches`
  - `POST /api/v1/buyers/{buyerId}/receipts`
  - `POST /api/v1/ledger/reversals`
  - `POST /api/v1/bonus-releases` / `POST /api/v1/bonus-escrow-releases`
  - `POST /api/v1/trip-settlements`
- **PG16 Verification:** `UNVERIFIED` locally (run `scripts/verify-all.sh`).

## 3. Harbour-Scoped Benchmarks Endpoint for `HARBOUR_ADMIN`
- **Context:** `GET /api/v1/benchmarks/harbours` exposes cross-tenant aggregates and is restricted to `SUPER_ADMIN` only.
- **Scope:** If `HARBOUR_ADMIN` requires operational benchmarking, add a separate tenant-scoped or k-anonymized aggregate endpoint that never discloses other harbours' revenue or volumes.
- **Acceptance criteria:** `HARBOUR_ADMIN` receives only their own harbour metrics plus anonymized percentile bands with a minimum cohort size (`k >= 5`).

---

*Note: Standing `SUPER_ADMIN` tenant-data access has been removed and replaced by tenant-approved, time-boxed access grants (`core.access_grants`, migration `028_operator_access_grants.sql`) with **no break-glass / emergency override**. See `docs/OPERATOR_ACCESS.md`.*
