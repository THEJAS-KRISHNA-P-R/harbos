-- HarbourOS Migration 028: Time-Boxed Tenant-Approved Operator Access Grants (No Break-Glass)
-- Runs inside a single transaction via `harbourctl migrate` (executed by harbour_owner).
--
-- Security Invariants:
--   1. core.access_grants is tenant-scoped with ENABLE + FORCE ROW LEVEL SECURITY.
--   2. DB enforces: approved_by != requested_by, approved_by is an active HARBOUR_ADMIN of the
--      same tenant, expires_at <= approved_at + 60 minutes, expires_at is immutable once ACTIVE
--      (extension requires a new request), and at most one ACTIVE grant per (tenant, requester, scope).
--   3. core.audit_logs gains nullable grant_id so every action under a grant links back to the grant
--      without altering ledger.journals or ledger.entries structure or hash-chain format.
--   4. RESTRICTIVE RLS policies on core tenant tables block harbour_app queries when
--      app.actor_role = 'SUPER_ADMIN' unless core.has_active_access_grant(...) returns true.

CREATE TABLE IF NOT EXISTS core.access_grants (
  id text PRIMARY KEY,
  tenant_id text NOT NULL REFERENCES core.tenants(tenant_id),
  requested_by text NOT NULL,
  approved_by text,
  scope text NOT NULL CHECK (scope IN ('DATA_READ', 'MASTERDATA_WRITE', 'LOT_WRITE', 'LEDGER_WRITE')),
  reason text NOT NULL CHECK (char_length(btrim(reason)) >= 20),
  ticket_ref text,
  status text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'ACTIVE', 'DENIED', 'EXPIRED', 'REVOKED')),
  requested_at timestamptz NOT NULL DEFAULT now(),
  approved_at timestamptz,
  expires_at timestamptz,
  revoked_at timestamptz,
  revoked_by text,
  CONSTRAINT chk_access_grants_no_self_approval
    CHECK (approved_by IS NULL OR approved_by <> requested_by),
  CONSTRAINT chk_access_grants_active_fields
    CHECK (status <> 'ACTIVE' OR (approved_by IS NOT NULL AND approved_at IS NOT NULL AND expires_at IS NOT NULL)),
  CONSTRAINT chk_access_grants_max_60m
    CHECK (expires_at IS NULL OR (approved_at IS NOT NULL AND expires_at > approved_at AND expires_at <= approved_at + interval '60 minutes'))
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_access_grants_one_active
  ON core.access_grants (tenant_id, requested_by, scope)
  WHERE status = 'ACTIVE';

CREATE INDEX IF NOT EXISTS idx_access_grants_tenant_status
  ON core.access_grants (tenant_id, status, expires_at DESC);

ALTER TABLE core.access_grants ENABLE ROW LEVEL SECURITY;
ALTER TABLE core.access_grants FORCE ROW LEVEL SECURITY;

-- Additive link column on core.audit_logs (ledger.journals and ledger.entries remain untouched).
ALTER TABLE core.audit_logs ADD COLUMN IF NOT EXISTS grant_id text;
CREATE INDEX IF NOT EXISTS idx_audit_logs_grant_id
  ON core.audit_logs (tenant_id, grant_id)
  WHERE grant_id IS NOT NULL;

-- Trigger enforcing same-tenant HARBOUR_ADMIN approver/revoker and immutable ACTIVE window.
CREATE OR REPLACE FUNCTION core.enforce_access_grant_rules()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  v_role text;
  v_active boolean;
  v_erased timestamptz;
BEGIN
  -- Disallow extending or altering an already-ACTIVE grant window/scope/actors.
  IF TG_OP = 'UPDATE' AND OLD.status = 'ACTIVE' THEN
    IF NEW.tenant_id <> OLD.tenant_id
       OR NEW.requested_by <> OLD.requested_by
       OR NEW.approved_by IS DISTINCT FROM OLD.approved_by
       OR NEW.scope <> OLD.scope
       OR NEW.approved_at IS DISTINCT FROM OLD.approved_at
       OR NEW.expires_at IS DISTINCT FROM OLD.expires_at THEN
      RAISE EXCEPTION 'ACTIVE access grant window, scope, and actors are immutable (extension requires a new request)';
    END IF;
    IF NEW.status NOT IN ('ACTIVE', 'EXPIRED', 'REVOKED') THEN
      RAISE EXCEPTION 'Invalid transition from ACTIVE to %', NEW.status;
    END IF;
  END IF;

  -- Terminal states cannot be reactivated.
  IF TG_OP = 'UPDATE' AND OLD.status IN ('DENIED', 'EXPIRED', 'REVOKED') AND NEW.status <> OLD.status THEN
    RAISE EXCEPTION 'Terminal access grant status % cannot transition to %', OLD.status, NEW.status;
  END IF;

  -- Validate approver belongs to the SAME tenant with active HARBOUR_ADMIN role.
  IF NEW.approved_by IS NOT NULL THEN
    SELECT u.role, u.is_active, u.erased_at
      INTO v_role, v_active, v_erased
      FROM core.users u
     WHERE u.user_id = NEW.approved_by
       AND u.tenant_id = NEW.tenant_id;
    IF NOT FOUND OR v_role <> 'HARBOUR_ADMIN' OR v_active IS NOT TRUE OR v_erased IS NOT NULL THEN
      RAISE EXCEPTION 'Access grant approver must be an active HARBOUR_ADMIN of tenant %', NEW.tenant_id;
    END IF;
  END IF;

  -- Validate revoker belongs to the SAME tenant with active HARBOUR_ADMIN role.
  IF NEW.status = 'REVOKED' THEN
    IF NEW.revoked_by IS NULL THEN
      RAISE EXCEPTION 'revoked_by is required when revoking an access grant';
    END IF;
    SELECT u.role, u.is_active, u.erased_at
      INTO v_role, v_active, v_erased
      FROM core.users u
     WHERE u.user_id = NEW.revoked_by
       AND u.tenant_id = NEW.tenant_id;
    IF NOT FOUND OR v_role <> 'HARBOUR_ADMIN' OR v_active IS NOT TRUE OR v_erased IS NOT NULL THEN
      RAISE EXCEPTION 'Access grant revoker must be an active HARBOUR_ADMIN of tenant %', NEW.tenant_id;
    END IF;
  END IF;

  RETURN NEW;
END
$$;

DROP TRIGGER IF EXISTS trg_access_grants_enforce ON core.access_grants;
CREATE TRIGGER trg_access_grants_enforce
  BEFORE INSERT OR UPDATE ON core.access_grants
  FOR EACH ROW
  EXECUTE FUNCTION core.enforce_access_grant_rules();

-- Security-definer helper for DB-level RLS backstop (read-only boolean check).
CREATE OR REPLACE FUNCTION core.has_active_access_grant(
  p_tenant_id text,
  p_actor_id text,
  p_scope text
)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = core, pg_temp
AS $$
  SELECT EXISTS (
    SELECT 1
      FROM core.access_grants g
     WHERE g.tenant_id = p_tenant_id
       AND g.requested_by = p_actor_id
       AND g.status = 'ACTIVE'
       AND g.expires_at > now()
       AND (
         g.scope = p_scope
         OR (p_scope = 'DATA_READ' AND g.scope IN ('DATA_READ', 'MASTERDATA_WRITE', 'LOT_WRITE', 'LEDGER_WRITE'))
       )
  );
$$;

-- Policies for core.access_grants (tenant isolation for harbour_app, explicit access for harbour_platform).
DROP POLICY IF EXISTS access_grants_app_tenant ON core.access_grants;
CREATE POLICY access_grants_app_tenant
  ON core.access_grants
  FOR ALL
  TO harbour_app
  USING (tenant_id = current_setting('app.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('app.tenant_id', true));

DROP POLICY IF EXISTS access_grants_platform ON core.access_grants;
CREATE POLICY access_grants_platform
  ON core.access_grants
  FOR ALL
  TO harbour_platform
  USING (true)
  WITH CHECK (true);

-- Explicit ownership & least-privilege grants matching migration 023.
ALTER TABLE core.access_grants OWNER TO harbour_owner;
ALTER FUNCTION core.enforce_access_grant_rules() OWNER TO harbour_owner;
ALTER FUNCTION core.has_active_access_grant(text, text, text) OWNER TO harbour_owner;

REVOKE ALL ON core.access_grants FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE ON core.access_grants TO harbour_app;
GRANT SELECT, INSERT, UPDATE ON core.access_grants TO harbour_platform;
GRANT EXECUTE ON FUNCTION core.has_active_access_grant(text, text, text) TO harbour_app, harbour_platform;

-- RESTRICTIVE DB-level backstop policies on sensitive tenant tables for harbour_app:
-- Normal tenant users pass in O(1) (app.actor_role IS DISTINCT FROM 'SUPER_ADMIN').
-- When app.actor_role = 'SUPER_ADMIN', PostgreSQL itself rejects access without an ACTIVE, unexpired grant.
DO $$
DECLARE
  v_item record;
BEGIN
  FOR v_item IN
    SELECT * FROM (VALUES
      ('ledger',  'journals',                 'LEDGER_WRITE'),
      ('ledger',  'entries',                  'LEDGER_WRITE'),
      ('ledger',  'reversal_requests',        'LEDGER_WRITE'),
      ('ledger',  'payout_batches',           'LEDGER_WRITE'),
      ('ledger',  'payout_batch_items',       'LEDGER_WRITE'),
      ('ledger',  'buyer_receipts',           'LEDGER_WRITE'),
      ('auction', 'lots',                     'LOT_WRITE'),
      ('auction', 'sale_allocations',         'LEDGER_WRITE'),
      ('harbour', 'beneficiary_bank_accounts','LEDGER_WRITE'),
      ('harbour', 'buyers',                   'MASTERDATA_WRITE'),
      ('harbour', 'fishermen',                'MASTERDATA_WRITE'),
      ('harbour', 'vessels',                  'MASTERDATA_WRITE'),
      ('harbour', 'species',                  'MASTERDATA_WRITE')
    ) AS t(sch, tbl, write_scope)
  LOOP
    IF EXISTS (SELECT 1 FROM pg_tables WHERE schemaname = v_item.sch AND tablename = v_item.tbl) THEN
      EXECUTE format('DROP POLICY IF EXISTS restrict_super_admin_read ON %I.%I', v_item.sch, v_item.tbl);
      EXECUTE format(
        'CREATE POLICY restrict_super_admin_read ON %I.%I AS RESTRICTIVE FOR SELECT TO harbour_app USING (current_setting(''app.actor_role'', true) IS DISTINCT FROM ''SUPER_ADMIN'' OR core.has_active_access_grant(tenant_id, current_setting(''app.actor_id'', true), ''DATA_READ''))',
        v_item.sch, v_item.tbl
      );
      EXECUTE format('DROP POLICY IF EXISTS restrict_super_admin_ins ON %I.%I', v_item.sch, v_item.tbl);
      EXECUTE format(
        'CREATE POLICY restrict_super_admin_ins ON %I.%I AS RESTRICTIVE FOR INSERT TO harbour_app WITH CHECK (current_setting(''app.actor_role'', true) IS DISTINCT FROM ''SUPER_ADMIN'' OR core.has_active_access_grant(tenant_id, current_setting(''app.actor_id'', true), %L))',
        v_item.sch, v_item.tbl, v_item.write_scope
      );
      EXECUTE format('DROP POLICY IF EXISTS restrict_super_admin_upd ON %I.%I', v_item.sch, v_item.tbl);
      EXECUTE format(
        'CREATE POLICY restrict_super_admin_upd ON %I.%I AS RESTRICTIVE FOR UPDATE TO harbour_app USING (current_setting(''app.actor_role'', true) IS DISTINCT FROM ''SUPER_ADMIN'' OR core.has_active_access_grant(tenant_id, current_setting(''app.actor_id'', true), %L)) WITH CHECK (current_setting(''app.actor_role'', true) IS DISTINCT FROM ''SUPER_ADMIN'' OR core.has_active_access_grant(tenant_id, current_setting(''app.actor_id'', true), %L))',
        v_item.sch, v_item.tbl, v_item.write_scope, v_item.write_scope
      );
    END IF;
  END LOOP;
END
$$;
