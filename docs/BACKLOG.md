# HarbourOS Engineering Backlog (`docs/BACKLOG.md`)

Items explicitly deferred from the database-layer hardening pass (with rationale and acceptance criteria).

---

## 1. Payment-to-Ledger Reconciliation Job (Mitigates Compromised `harbour_platform`)
- **Context:** Per `docs/DB.md`, even after migration `023` isolates `harbour_owner` and revokes `UPDATE`/`DELETE`/`TRUNCATE`/`TRIGGER` on the ledger, a compromised `harbour_platform` role still has `INSERT` on `ledger.journals`, `ledger.entries`, and `ledger.buyer_receipts`, so it could theoretically **forge receipt journals** without a real payment capture.
- **Scope:** Add a scheduled reconciliation job (`harbourctl reconcile-payments` or worker task) comparing:
  - `payments.payment_intents` (status `CAPTURED`/`SETTLED`) and `payments.webhook_events` (verified provider events)
  - vs posted `ledger.buyer_receipts` and corresponding `ledger.journals` (`reference_type = 'BUYER_RECEIPT'`)
  - plus periodic fetch against the upstream Razorpay Settlements API for an out-of-band check.
- **Alerting:** Emit a critical Prometheus alert on **any** count or integer-paise amount mismatch (unbacked receipt journal, duplicate receipt for one intent, or captured payment missing a receipt beyond SLA).
- **Acceptance criteria:** Runs read-only on `harbour_app` / `harbour_platform`, fails loudly on any discrepancy, and ships with a PG16 test injecting a forged receipt journal with no matching `payment_intents` row.

## 2. Adopt Generic `core.idempotency_keys` on Payout, Receipt & Reversal Endpoints (Task E1)
- **Context:** Migration `025` hardened `auction.sale_allocations` idempotency (`request_hash NOT NULL`, strict 409 mismatch, savepoint rollback preventing orphan journals). Generic `core.idempotency_keys` already exists in the schema but is not yet enforced uniformly on payout batch creation/release, buyer receipt posting, and dual-key ledger reversals.
- **Scope:** Reuse the same `request_hash` + `ON CONFLICT DO NOTHING` + savepoint rollback pattern across:
  - `POST /api/v1/payout-batches`
  - buyer receipt / payment capture posting endpoints
  - `POST /api/v1/ledger/reversals`
- **Acceptance criteria:** Concurrent duplicate calls return strictly one `201` and replay `200` with zero orphan journals; reusing a key with a modified payload returns `409 Conflict`.
