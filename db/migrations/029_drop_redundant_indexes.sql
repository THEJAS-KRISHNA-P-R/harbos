-- Migration 029: Drop exact-duplicate and leftmost-prefix redundant indexes.
-- Shipped migrations (<= 014) remain unmodified per repository invariants.
-- Runs inside db.RunMigrations transaction, so plain DROP INDEX IF EXISTS is used
-- (PostgreSQL forbids DROP INDEX CONCURRENTLY inside a transaction block).

-- 1. core.audit_logs: both are exact duplicates / leftmost prefixes of
--    idx_audit_logs_tenant_created_id (tenant_id, created_at DESC, audit_id DESC).
DROP INDEX IF EXISTS core.idx_audit_logs_tenant_created;
DROP INDEX IF EXISTS core.idx_audit_logs_tenant_created_desc;

-- 2. auction.sale_allocations: non-unique duplicate of unique
--    idx_sale_allocations_tenant_idempotency (tenant_id, idempotency_key).
DROP INDEX IF EXISTS auction.idx_allocations_tenant_idempotency;

-- 3. Leftmost-prefix overlaps superseded by newer covering composite indexes:
--    - auction.lots: idx_lots_tenant_fisherman_created (tenant_id, fisherman_id, created_at DESC, lot_id DESC)
DROP INDEX IF EXISTS auction.idx_lots_tenant_fisherman;
--    - auction.sale_allocations: idx_allocations_tenant_buyer_created (tenant_id, buyer_id, created_at DESC, allocation_id DESC)
DROP INDEX IF EXISTS auction.idx_allocations_tenant_buyer;
--    - ledger.buyer_receipts: idx_buyer_receipts_tenant_buyer_created (tenant_id, buyer_id, created_at DESC)
DROP INDEX IF EXISTS ledger.idx_buyer_receipts_tenant_buyer;
--    - ledger.payout_batch_items: idx_payout_batch_items_batch_status (tenant_id, batch_id, item_status)
DROP INDEX IF EXISTS ledger.idx_payout_batch_items_tenant_batch;
--    - sync.outbox_events: idx_outbox_events_poll_created (status, next_attempt_at ASC, created_at ASC)
DROP INDEX IF EXISTS sync.idx_outbox_events_poll;
