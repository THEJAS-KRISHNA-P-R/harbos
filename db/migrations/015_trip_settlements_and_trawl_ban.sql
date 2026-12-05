-- HarbourOS Migration 015: Persistent Boat Trip Economics ("Panku") Ledger & Seasonal Trawl-Ban Governance
-- Strict multi-tenant isolation with ENABLE + FORCE ROW LEVEL SECURITY and permissive tenant_access_allowed policies.

CREATE TABLE IF NOT EXISTS harbour.trip_settlements (
  trip_settlement_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES core.tenants(tenant_id) ON DELETE CASCADE,
  vessel_id TEXT NOT NULL REFERENCES harbour.vessels(vessel_id),
  fisherman_id TEXT NOT NULL REFERENCES harbour.fishermen(fisherman_id),
  trip_date TEXT NOT NULL,
  net_proceeds_paise BIGINT NOT NULL CHECK (net_proceeds_paise >= 0),
  diesel_paise BIGINT NOT NULL DEFAULT 0 CHECK (diesel_paise >= 0),
  ice_paise BIGINT NOT NULL DEFAULT 0 CHECK (ice_paise >= 0),
  harbour_fees_paise BIGINT NOT NULL DEFAULT 0 CHECK (harbour_fees_paise >= 0),
  provisions_paise BIGINT NOT NULL DEFAULT 0 CHECK (provisions_paise >= 0),
  total_expenses_paise BIGINT NOT NULL DEFAULT 0 CHECK (total_expenses_paise >= 0),
  boat_share_pct INTEGER NOT NULL CHECK (boat_share_pct >= 0 AND boat_share_pct <= 100),
  crew_count INTEGER NOT NULL CHECK (crew_count >= 1 AND crew_count <= 60),
  boat_owner_net_paise BIGINT NOT NULL DEFAULT 0,
  crew_pool_paise BIGINT NOT NULL DEFAULT 0,
  per_crew_share_paise BIGINT NOT NULL DEFAULT 0,
  notes TEXT,
  recorded_by_user_id TEXT NOT NULL,
  created_at TEXT NOT NULL
);

ALTER TABLE harbour.trip_settlements ENABLE ROW LEVEL SECURITY;
ALTER TABLE harbour.trip_settlements FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation_trip_settlements ON harbour.trip_settlements;
CREATE POLICY tenant_isolation_trip_settlements ON harbour.trip_settlements
  USING (core.tenant_access_allowed(tenant_id))
  WITH CHECK (core.tenant_access_allowed(tenant_id));

GRANT SELECT, INSERT, UPDATE ON harbour.trip_settlements TO harbour_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON harbour.trip_settlements TO harbour_platform;

CREATE INDEX IF NOT EXISTS idx_trip_settlements_tenant_created
  ON harbour.trip_settlements (tenant_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_trip_settlements_tenant_fisherman
  ON harbour.trip_settlements (tenant_id, fisherman_id, created_at DESC);

CREATE TABLE IF NOT EXISTS harbour.trawl_ban_windows (
  window_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES core.tenants(tenant_id) ON DELETE CASCADE,
  season_label TEXT NOT NULL,
  starts_on TEXT NOT NULL,
  ends_on TEXT NOT NULL,
  exempt_vessel_classes TEXT NOT NULL DEFAULT 'TRADITIONAL_NON_MOTORIZED,ARTISANAL_OUTBOARD',
  advisory_note TEXT NOT NULL,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  updated_by_user_id TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

ALTER TABLE harbour.trawl_ban_windows ENABLE ROW LEVEL SECURITY;
ALTER TABLE harbour.trawl_ban_windows FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation_trawl_ban_windows ON harbour.trawl_ban_windows;
CREATE POLICY tenant_isolation_trawl_ban_windows ON harbour.trawl_ban_windows
  USING (core.tenant_access_allowed(tenant_id))
  WITH CHECK (core.tenant_access_allowed(tenant_id));

GRANT SELECT, INSERT, UPDATE ON harbour.trawl_ban_windows TO harbour_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON harbour.trawl_ban_windows TO harbour_platform;

CREATE INDEX IF NOT EXISTS idx_trawl_ban_windows_tenant_active
  ON harbour.trawl_ban_windows (tenant_id, is_active, starts_on DESC);
