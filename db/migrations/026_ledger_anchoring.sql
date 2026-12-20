-- HarbourOS Migration 026: Hourly Signed Ledger Anchoring Table (Append-Only)
-- Runs inside a single transaction via `harbourctl migrate` (executed by harbour_owner).
--
-- Leaves existing ledger.daily_anchors intact and unbroken. Adds ledger.anchor_events to store
-- hourly Ed25519-signed ledger head checkpoints (hashes + sequence numbers only; zero PII).

CREATE TABLE IF NOT EXISTS ledger.anchor_events (
  anchor_id text PRIMARY KEY,
  tenant_id text NOT NULL REFERENCES core.tenants(tenant_id),
  last_entry_seq bigint NOT NULL CHECK (last_entry_seq >= 0),
  head_hash text NOT NULL CHECK (length(head_hash) = 64),
  anchored_at timestamptz NOT NULL,
  key_id text NOT NULL,
  signature_alg text NOT NULL CHECK (signature_alg IN ('ED25519')),
  signature_b64 text NOT NULL,
  sink_uri text,
  sink_status text NOT NULL CHECK (sink_status IN ('PUSHED', 'LOCAL_ONLY', 'FAILED')),
  UNIQUE (tenant_id, anchored_at)
);

CREATE INDEX IF NOT EXISTS idx_anchor_events_tenant_anchored_at
  ON ledger.anchor_events (tenant_id, anchored_at DESC);

ALTER TABLE ledger.anchor_events OWNER TO harbour_owner;
ALTER TABLE ledger.anchor_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE ledger.anchor_events FORCE ROW LEVEL SECURITY;

-- Append-only enforcement (reuses ledger.forbid_mutation() owned by harbour_owner).
DROP TRIGGER IF EXISTS trg_anchor_events_immutable ON ledger.anchor_events;
CREATE TRIGGER trg_anchor_events_immutable
  BEFORE UPDATE OR DELETE ON ledger.anchor_events
  FOR EACH ROW EXECUTE FUNCTION ledger.forbid_mutation();

DROP TRIGGER IF EXISTS trg_anchor_events_no_truncate ON ledger.anchor_events;
CREATE TRIGGER trg_anchor_events_no_truncate
  BEFORE TRUNCATE ON ledger.anchor_events
  EXECUTE FUNCTION ledger.forbid_mutation();

-- Tenant-scoped read policy for harbour_app; append-only read+insert policy for harbour_platform.
DROP POLICY IF EXISTS tenant_isolation_anchor_events ON ledger.anchor_events;
CREATE POLICY tenant_isolation_anchor_events ON ledger.anchor_events
  FOR SELECT TO harbour_app
  USING (core.tenant_access_allowed(tenant_id));

DROP POLICY IF EXISTS platform_select_anchor_events ON ledger.anchor_events;
CREATE POLICY platform_select_anchor_events ON ledger.anchor_events
  FOR SELECT TO harbour_platform
  USING (true);

DROP POLICY IF EXISTS platform_insert_anchor_events ON ledger.anchor_events;
CREATE POLICY platform_insert_anchor_events ON ledger.anchor_events
  FOR INSERT TO harbour_platform
  WITH CHECK (true);

REVOKE ALL ON ledger.anchor_events FROM PUBLIC, harbour_app, harbour_platform;
GRANT SELECT ON ledger.anchor_events TO harbour_app;
GRANT SELECT, INSERT ON ledger.anchor_events TO harbour_platform;
