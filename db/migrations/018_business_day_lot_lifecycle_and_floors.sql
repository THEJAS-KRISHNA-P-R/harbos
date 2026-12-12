-- HarbourOS Migration 018: Harbour Business Day, Lot Lifecycle (VOIDED/WITHDRAWN/UNSOLD/Weight Correction) & Multi-Floor Auction Points

-- 1. Tenant business-day timezone & unsold-lot close policy
ALTER TABLE core.tenants
  ADD COLUMN IF NOT EXISTS timezone TEXT NOT NULL DEFAULT 'Asia/Kolkata';

ALTER TABLE core.tenants
  ADD COLUMN IF NOT EXISTS unsold_lot_policy TEXT NOT NULL DEFAULT 'CARRY_OVER';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'tenants_unsold_lot_policy_check'
      AND conrelid = 'core.tenants'::regclass
  ) THEN
    ALTER TABLE core.tenants
      ADD CONSTRAINT tenants_unsold_lot_policy_check
      CHECK (unsold_lot_policy IN ('CARRY_OVER', 'RETURN_TO_FISHER'));
  END IF;
END $$;

-- 2. Multi-floor auction points (`auction.floors`)
CREATE TABLE IF NOT EXISTS auction.floors (
  floor_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES core.tenants(tenant_id) ON DELETE CASCADE,
  floor_code TEXT NOT NULL,
  name_en TEXT NOT NULL,
  name_ml TEXT NOT NULL,
  active_lot_id TEXT REFERENCES auction.lots(lot_id) ON DELETE SET NULL,
  auction_mode TEXT NOT NULL DEFAULT 'PHYSICAL_SHOUT',
  min_bid_increment_paise BIGINT NOT NULL DEFAULT 1000 CHECK (min_bid_increment_paise > 0),
  dutch_start_price_paise BIGINT CHECK (dutch_start_price_paise IS NULL OR dutch_start_price_paise >= 0),
  dutch_floor_price_paise BIGINT CHECK (dutch_floor_price_paise IS NULL OR dutch_floor_price_paise >= 0),
  dutch_step_paise BIGINT CHECK (dutch_step_paise IS NULL OR dutch_step_paise > 0),
  dutch_interval_sec INTEGER NOT NULL DEFAULT 3 CHECK (dutch_interval_sec >= 1 AND dutch_interval_sec <= 60),
  dutch_started_at TEXT,
  dutch_stopped_at TEXT,
  dutch_winner_bid_id TEXT,
  is_active BOOLEAN NOT NULL DEFAULT true,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (tenant_id, floor_code)
);

ALTER TABLE auction.floors ENABLE ROW LEVEL SECURITY;
ALTER TABLE auction.floors FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation_auction_floors ON auction.floors;
CREATE POLICY tenant_isolation_auction_floors ON auction.floors
  USING (core.tenant_access_allowed(tenant_id))
  WITH CHECK (core.tenant_access_allowed(tenant_id));

GRANT SELECT, INSERT, UPDATE, DELETE ON auction.floors TO harbour_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON auction.floors TO harbour_platform;

CREATE INDEX IF NOT EXISTS idx_auction_floors_tenant_active
  ON auction.floors (tenant_id, is_active, floor_code ASC);

-- Backfill one primary floor (`PIT-01`) per existing tenant, preserving any existing live_floor_state
INSERT INTO auction.floors (
  floor_id, tenant_id, floor_code, name_en, name_ml,
  active_lot_id, auction_mode, min_bid_increment_paise,
  dutch_start_price_paise, dutch_step_paise, dutch_interval_sec, dutch_started_at,
  is_active, created_at, updated_at
)
SELECT
  'FLR-' || t.tenant_id || '-01',
  t.tenant_id,
  'PIT-01',
  'Main Auction Pit 1',
  'പ്രധാന ലേല തട്ട് 1',
  lfs.active_lot_id,
  COALESCE(lfs.auction_mode, 'PHYSICAL_SHOUT'),
  1000,
  lfs.dutch_start_price_paise,
  lfs.dutch_step_paise,
  COALESCE(lfs.dutch_interval_sec, 3),
  lfs.dutch_started_at,
  true,
  COALESCE(lfs.updated_at, to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),
  COALESCE(lfs.updated_at, to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
FROM core.tenants t
LEFT JOIN auction.live_floor_state lfs ON lfs.tenant_id = t.tenant_id
ON CONFLICT (floor_id) DO NOTHING;

-- 3. Associate sessions, bids, lots, and realtime events with floors
ALTER TABLE auction.sessions
  ADD COLUMN IF NOT EXISTS floor_id TEXT REFERENCES auction.floors(floor_id) ON DELETE SET NULL;

UPDATE auction.sessions
SET floor_id = 'FLR-' || tenant_id || '-01'
WHERE floor_id IS NULL;

CREATE INDEX IF NOT EXISTS idx_auction_sessions_tenant_floor_status
  ON auction.sessions (tenant_id, floor_id, status);

ALTER TABLE auction.live_floor_bids
  ADD COLUMN IF NOT EXISTS floor_id TEXT REFERENCES auction.floors(floor_id) ON DELETE SET NULL;

UPDATE auction.live_floor_bids
SET floor_id = 'FLR-' || tenant_id || '-01'
WHERE floor_id IS NULL;

CREATE INDEX IF NOT EXISTS idx_live_floor_bids_tenant_floor_lot_status
  ON auction.live_floor_bids (tenant_id, floor_id, lot_id, status, price_per_kg_paise DESC, created_at DESC);

ALTER TABLE core.realtime_events
  ADD COLUMN IF NOT EXISTS floor_id TEXT;

CREATE INDEX IF NOT EXISTS idx_realtime_events_tenant_floor_seq
  ON core.realtime_events (tenant_id, floor_id, event_seq DESC);

-- 4. Lot business date + lifecycle columns (VOIDED, WITHDRAWN, UNSOLD, Weight Correction)
ALTER TABLE auction.lots
  ADD COLUMN IF NOT EXISTS business_date TEXT;

ALTER TABLE auction.lots
  ADD COLUMN IF NOT EXISTS floor_id TEXT REFERENCES auction.floors(floor_id) ON DELETE SET NULL;

ALTER TABLE auction.lots
  ADD COLUMN IF NOT EXISTS void_requested_by_user_id TEXT;

ALTER TABLE auction.lots
  ADD COLUMN IF NOT EXISTS void_requested_at TEXT;

ALTER TABLE auction.lots
  ADD COLUMN IF NOT EXISTS void_approved_by_user_id TEXT;

ALTER TABLE auction.lots
  ADD COLUMN IF NOT EXISTS void_reason TEXT;

ALTER TABLE auction.lots
  ADD COLUMN IF NOT EXISTS voided_at TEXT;

ALTER TABLE auction.lots
  ADD COLUMN IF NOT EXISTS withdrawn_by_user_id TEXT;

ALTER TABLE auction.lots
  ADD COLUMN IF NOT EXISTS withdrawn_at TEXT;

ALTER TABLE auction.lots
  ADD COLUMN IF NOT EXISTS withdrawn_reason TEXT;

ALTER TABLE auction.lots
  ADD COLUMN IF NOT EXISTS weight_corrected_at TEXT;

ALTER TABLE auction.lots
  ADD COLUMN IF NOT EXISTS weight_corrected_by_user_id TEXT;

ALTER TABLE auction.lots
  ADD COLUMN IF NOT EXISTS original_net_grams BIGINT;

ALTER TABLE auction.lots
  ADD COLUMN IF NOT EXISTS weight_correction_reason TEXT;

ALTER TABLE auction.lots
  ADD COLUMN IF NOT EXISTS unsold_resolution TEXT;

ALTER TABLE auction.lots
  ADD COLUMN IF NOT EXISTS unsold_at TEXT;

DO $$
DECLARE
  c_name text;
BEGIN
  FOR c_name IN
    SELECT conname
    FROM pg_constraint
    WHERE conrelid = 'auction.lots'::regclass
      AND contype = 'c'
      AND pg_get_constraintdef(oid) LIKE '%WEIGHED_PENDING_INSPECTION%'
  LOOP
    EXECUTE format('ALTER TABLE auction.lots DROP CONSTRAINT %I', c_name);
  END LOOP;
END $$;

ALTER TABLE auction.lots
  ADD CONSTRAINT lots_status_check CHECK (
    status IN (
      'WEIGHED_PENDING_INSPECTION',
      'OPEN_FOR_AUCTION',
      'PARTIALLY_SOLD',
      'FULLY_SOLD',
      'BLOCKED_UNFIT',
      'VOIDED',
      'WITHDRAWN',
      'UNSOLD'
    )
  );

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'lots_unsold_resolution_check'
      AND conrelid = 'auction.lots'::regclass
  ) THEN
    ALTER TABLE auction.lots
      ADD CONSTRAINT lots_unsold_resolution_check
      CHECK (unsold_resolution IS NULL OR unsold_resolution IN ('CARRY_OVER', 'RETURN_TO_FISHER'));
  END IF;
END $$;

-- Backfill business_date in Asia/Kolkata from created_at ISO timestamp
UPDATE auction.lots
SET business_date = CASE
  WHEN created_at ~ '^\d{4}-\d{2}-\d{2}T'
    THEN to_char((created_at::timestamptz) AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD')
  ELSE substr(created_at, 1, 10)
END
WHERE business_date IS NULL;

CREATE INDEX IF NOT EXISTS idx_lots_tenant_bdate_status
  ON auction.lots (tenant_id, business_date, status, created_at DESC, lot_id DESC);

CREATE INDEX IF NOT EXISTS idx_lots_tenant_fisherman_created
  ON auction.lots (tenant_id, fisherman_id, created_at DESC, lot_id DESC);

CREATE INDEX IF NOT EXISTS idx_allocations_tenant_buyer_created
  ON auction.sale_allocations (tenant_id, buyer_id, created_at DESC, allocation_id DESC);
