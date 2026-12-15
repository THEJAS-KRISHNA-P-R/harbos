-- HarbourOS Migration 021: Additive covering & partial performance indexes
-- Zero-downtime safe: all indexes use IF NOT EXISTS and are purely additive.

-- 1. Partial index for active/open auction lots (GET /api/v1/lots/open & /api/v1/bootstrap)
CREATE INDEX IF NOT EXISTS idx_lots_tenant_open_created
  ON auction.lots (tenant_id, created_at DESC, lot_id DESC)
  WHERE status IN ('WEIGHED_PENDING_INSPECTION', 'OPEN_FOR_AUCTION', 'PARTIALLY_SOLD');

-- 2. Covering sort index for live auction floor bid book (eliminates filesort on GET /api/v1/auction/floor)
CREATE INDEX IF NOT EXISTS idx_live_floor_bids_tenant_lot_price
  ON auction.live_floor_bids (tenant_id, lot_id, price_per_kg_paise DESC, created_at ASC);

-- 3. Partial index for positive-balance ledger accounts (payout batch sweep & bonus escrow release)
CREATE INDEX IF NOT EXISTS idx_accounts_tenant_kind_positive
  ON ledger.accounts (tenant_id, kind, owner_entity_id)
  WHERE balance_paise > 0;

-- 4. Composite index for account-scoped ledger history lookups
CREATE INDEX IF NOT EXISTS idx_entries_tenant_account_seq
  ON ledger.entries (tenant_id, account_id, entry_seq DESC);

-- 5. Composite index for buyer receipt history sorted newest-first
CREATE INDEX IF NOT EXISTS idx_buyer_receipts_tenant_buyer_created
  ON ledger.buyer_receipts (tenant_id, buyer_id, created_at DESC);

-- 6. Partial index for active operator directory & per-tenant active user counts
CREATE INDEX IF NOT EXISTS idx_users_tenant_active_name
  ON core.users (tenant_id, full_name ASC)
  WHERE is_active = true;

-- 7. Partial index for worker outbox SKIP LOCKED polling (PENDING queue only)
CREATE INDEX IF NOT EXISTS idx_outbox_events_pending_next_attempt
  ON sync.outbox_events (next_attempt_at ASC)
  WHERE status = 'PENDING';

-- 8. Partial indexes for active (non-revoked) auth sessions and refresh tokens
CREATE INDEX IF NOT EXISTS idx_sessions_user_active
  ON core.sessions (user_id, expires_at DESC)
  WHERE revoked_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_refresh_tokens_user_active
  ON core.refresh_tokens (user_id)
  WHERE revoked_at IS NULL;

-- 9. Composite index for business-date sales report joins
CREATE INDEX IF NOT EXISTS idx_lots_tenant_bdate_lot
  ON auction.lots (tenant_id, business_date, lot_id);
