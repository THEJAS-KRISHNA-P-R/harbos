-- HarbourOS Migration 019: Hammer Override Audit Metadata & Fisher Annual Bonus Escrow Release (Act 16 s.16(3)(c))

-- 1. Configurable annual bonus release schedule per tenant (default August / Onam in Kerala)
ALTER TABLE core.tenants
  ADD COLUMN IF NOT EXISTS bonus_release_month INTEGER NOT NULL DEFAULT 8;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'tenants_bonus_release_month_check'
      AND conrelid = 'core.tenants'::regclass
  ) THEN
    ALTER TABLE core.tenants
      ADD CONSTRAINT tenants_bonus_release_month_check
      CHECK (bonus_release_month >= 1 AND bonus_release_month <= 12);
  END IF;
END $$;

-- 2. Record matched winning floor bid and optional auctioneer override reason on allocations
ALTER TABLE auction.sale_allocations
  ADD COLUMN IF NOT EXISTS matched_bid_id TEXT;

ALTER TABLE auction.sale_allocations
  ADD COLUMN IF NOT EXISTS hammer_override_reason TEXT;

-- 3. Fisher Bonus Escrow Release Runs (two-person approval -> balanced journal -> payout batch)
CREATE TABLE IF NOT EXISTS harbour.bonus_release_runs (
  release_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES core.tenants(tenant_id) ON DELETE CASCADE,
  release_code TEXT NOT NULL,
  release_label TEXT NOT NULL,
  release_year INTEGER NOT NULL CHECK (release_year >= 2020 AND release_year <= 2100),
  release_month INTEGER NOT NULL CHECK (release_month >= 1 AND release_month <= 12),
  business_date TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'PENDING_SECOND_APPROVAL'
    CHECK (status IN ('PENDING_SECOND_APPROVAL', 'APPROVED_PAID', 'CANCELLED')),
  total_amount_paise BIGINT NOT NULL CHECK (total_amount_paise > 0),
  fisherman_count INTEGER NOT NULL CHECK (fisherman_count > 0),
  requested_by_user_id TEXT NOT NULL,
  requested_by_name TEXT NOT NULL,
  requested_at TEXT NOT NULL,
  approved_by_user_id TEXT,
  approved_by_name TEXT,
  approved_at TEXT,
  approval_note TEXT,
  journal_id TEXT REFERENCES ledger.journals(journal_id),
  payout_batch_id TEXT REFERENCES ledger.payout_batches(batch_id),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (tenant_id, release_code)
);

ALTER TABLE harbour.bonus_release_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE harbour.bonus_release_runs FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation_harbour_bonus_release_runs ON harbour.bonus_release_runs;
CREATE POLICY tenant_isolation_harbour_bonus_release_runs ON harbour.bonus_release_runs
  USING (core.tenant_access_allowed(tenant_id))
  WITH CHECK (core.tenant_access_allowed(tenant_id));

GRANT SELECT, INSERT, UPDATE, DELETE ON harbour.bonus_release_runs TO harbour_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON harbour.bonus_release_runs TO harbour_platform;

CREATE INDEX IF NOT EXISTS idx_bonus_release_runs_tenant_created
  ON harbour.bonus_release_runs (tenant_id, created_at DESC);

-- 4. Per-fisher bonus release items snapshot
CREATE TABLE IF NOT EXISTS harbour.bonus_release_items (
  item_id TEXT PRIMARY KEY,
  release_id TEXT NOT NULL REFERENCES harbour.bonus_release_runs(release_id) ON DELETE CASCADE,
  tenant_id TEXT NOT NULL REFERENCES core.tenants(tenant_id) ON DELETE CASCADE,
  fisherman_id TEXT NOT NULL REFERENCES harbour.fishermen(fisherman_id),
  bonus_escrow_account_id TEXT NOT NULL REFERENCES ledger.accounts(account_id),
  payable_account_id TEXT NOT NULL REFERENCES ledger.accounts(account_id),
  amount_paise BIGINT NOT NULL CHECK (amount_paise > 0),
  created_at TEXT NOT NULL
);

ALTER TABLE harbour.bonus_release_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE harbour.bonus_release_items FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation_harbour_bonus_release_items ON harbour.bonus_release_items;
CREATE POLICY tenant_isolation_harbour_bonus_release_items ON harbour.bonus_release_items
  USING (core.tenant_access_allowed(tenant_id))
  WITH CHECK (core.tenant_access_allowed(tenant_id));

GRANT SELECT, INSERT, UPDATE, DELETE ON harbour.bonus_release_items TO harbour_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON harbour.bonus_release_items TO harbour_platform;

CREATE INDEX IF NOT EXISTS idx_bonus_release_items_tenant_release
  ON harbour.bonus_release_items (tenant_id, release_id);
