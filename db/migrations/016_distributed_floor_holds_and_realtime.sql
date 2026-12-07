-- HarbourOS Migration 016: Distributed Auction Floor State, Buyer Escrow Hold Lifecycle & Durable Realtime Event Log
-- Replaces single-process in-memory maps with crash-safe, multi-replica PostgreSQL tables under strict RLS.

CREATE TABLE IF NOT EXISTS auction.live_floor_state (
  tenant_id TEXT PRIMARY KEY REFERENCES core.tenants(tenant_id) ON DELETE CASCADE,
  active_lot_id TEXT REFERENCES auction.lots(lot_id) ON DELETE SET NULL,
  auction_mode TEXT NOT NULL DEFAULT 'PHYSICAL_SHOUT',
  dutch_start_price_paise BIGINT CHECK (dutch_start_price_paise IS NULL OR dutch_start_price_paise >= 0),
  dutch_step_paise BIGINT CHECK (dutch_step_paise IS NULL OR dutch_step_paise > 0),
  dutch_interval_sec INTEGER NOT NULL DEFAULT 3 CHECK (dutch_interval_sec >= 1 AND dutch_interval_sec <= 30),
  dutch_started_at TEXT,
  updated_at TEXT NOT NULL
);

ALTER TABLE auction.live_floor_state ENABLE ROW LEVEL SECURITY;
ALTER TABLE auction.live_floor_state FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation_live_floor_state ON auction.live_floor_state;
CREATE POLICY tenant_isolation_live_floor_state ON auction.live_floor_state
  USING (core.tenant_access_allowed(tenant_id))
  WITH CHECK (core.tenant_access_allowed(tenant_id));

GRANT SELECT, INSERT, UPDATE, DELETE ON auction.live_floor_state TO harbour_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON auction.live_floor_state TO harbour_platform;

CREATE TABLE IF NOT EXISTS auction.live_floor_bids (
  bid_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES core.tenants(tenant_id) ON DELETE CASCADE,
  lot_id TEXT NOT NULL REFERENCES auction.lots(lot_id) ON DELETE CASCADE,
  buyer_id TEXT NOT NULL REFERENCES harbour.buyers(buyer_id) ON DELETE CASCADE,
  paddle_no INTEGER NOT NULL,
  buyer_name TEXT NOT NULL,
  boxes_requested INTEGER NOT NULL CHECK (boxes_requested > 0),
  price_per_kg_paise BIGINT NOT NULL CHECK (price_per_kg_paise > 0),
  hold_paise BIGINT NOT NULL DEFAULT 0 CHECK (hold_paise >= 0),
  status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'OUTBID', 'WON', 'RELEASED', 'CANCELLED')),
  submitted_by_user_id TEXT NOT NULL,
  submitted_by_name TEXT NOT NULL,
  created_at TEXT NOT NULL,
  resolved_at TEXT
);

ALTER TABLE auction.live_floor_bids ENABLE ROW LEVEL SECURITY;
ALTER TABLE auction.live_floor_bids FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation_live_floor_bids ON auction.live_floor_bids;
CREATE POLICY tenant_isolation_live_floor_bids ON auction.live_floor_bids
  USING (core.tenant_access_allowed(tenant_id))
  WITH CHECK (core.tenant_access_allowed(tenant_id));

GRANT SELECT, INSERT, UPDATE ON auction.live_floor_bids TO harbour_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON auction.live_floor_bids TO harbour_platform;

CREATE INDEX IF NOT EXISTS idx_live_floor_bids_tenant_lot_status
  ON auction.live_floor_bids (tenant_id, lot_id, status, price_per_kg_paise DESC, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_live_floor_bids_tenant_buyer_active
  ON auction.live_floor_bids (tenant_id, buyer_id, status);

CREATE TABLE IF NOT EXISTS core.realtime_events (
  event_seq BIGSERIAL PRIMARY KEY,
  event_id TEXT NOT NULL UNIQUE,
  tenant_id TEXT NOT NULL REFERENCES core.tenants(tenant_id) ON DELETE CASCADE,
  event_type TEXT NOT NULL,
  target_id TEXT,
  actor_name TEXT,
  summary TEXT NOT NULL,
  emitted_at TEXT NOT NULL
);

ALTER TABLE core.realtime_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE core.realtime_events FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation_realtime_events ON core.realtime_events;
CREATE POLICY tenant_isolation_realtime_events ON core.realtime_events
  USING (core.tenant_access_allowed(tenant_id))
  WITH CHECK (core.tenant_access_allowed(tenant_id));

GRANT SELECT, INSERT ON core.realtime_events TO harbour_app;
GRANT USAGE, SELECT ON SEQUENCE core.realtime_events_event_seq_seq TO harbour_app;
GRANT SELECT, INSERT, DELETE ON core.realtime_events TO harbour_platform;
GRANT USAGE, SELECT ON SEQUENCE core.realtime_events_event_seq_seq TO harbour_platform;

CREATE INDEX IF NOT EXISTS idx_realtime_events_tenant_seq
  ON core.realtime_events (tenant_id, event_seq DESC);
