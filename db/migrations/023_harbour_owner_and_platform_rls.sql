-- HarbourOS Migration 023: Non-Owning harbour_platform, harbour_owner Separation, Explicit RLS Policies & security_invoker View
-- Runs inside a single transaction via `harbourctl migrate` (executed ONLY by harbour_owner / superuser).
--
-- Design (Option 1):
--   * harbour_owner owns all 6 domain schemas, tables, sequences, views, functions, and core.schema_migrations.
--   * harbour_platform is LOGIN NOBYPASSRLS NOCREATEDB NOCREATEROLE, owns ZERO objects, has NO DDL,
--     NO TRIGGER privilege, NO GRANT OPTION, and NO membership in harbour_owner.
--   * All tenant-scoped tables remain ENABLE + FORCE ROW LEVEL SECURITY.
--   * Cross-tenant access for harbour_platform is granted strictly via explicit PERMISSIVE policies
--     (`TO harbour_platform`) matching the audited WithPlatform() call sites.
--   * ledger.journals and ledger.entries remain strictly append-only (SELECT, INSERT only; U/D/T revoked).
--   * ledger.v_journal_balance_audit is switched to security_invoker = true (Task B1).
--
-- Managed Postgres (Cloud SQL / RDS) note: see docs/DB.md for the transitional upgrade & rollback procedure
-- if an existing database previously ran `harbourctl apply-owner-rls`.

-- 1. Ensure roles exist with least-privilege attributes (gracefully skip restricted ALTER ROLE flags on managed PG).
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'harbour_owner') THEN
    CREATE ROLE harbour_owner NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'harbour_app') THEN
    CREATE ROLE harbour_app LOGIN NOBYPASSRLS NOSUPERUSER NOCREATEDB NOCREATEROLE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'harbour_platform') THEN
    CREATE ROLE harbour_platform LOGIN NOBYPASSRLS NOSUPERUSER NOCREATEDB NOCREATEROLE;
  END IF;

  BEGIN
    ALTER ROLE harbour_app NOBYPASSRLS NOSUPERUSER NOCREATEDB NOCREATEROLE;
    ALTER ROLE harbour_platform NOBYPASSRLS NOSUPERUSER NOCREATEDB NOCREATEROLE;
  EXCEPTION
    WHEN insufficient_privilege THEN
      RAISE NOTICE 'Skipping role attribute ALTER (managed Postgres); verify rolbypassrls=false via docs/DB.md';
  END;

  -- Ensure runtime roles are NEVER members of harbour_owner.
  IF pg_has_role('harbour_platform', 'harbour_owner', 'MEMBER') AND current_user <> 'harbour_platform' THEN
    BEGIN
      REVOKE harbour_owner FROM harbour_platform;
    EXCEPTION WHEN insufficient_privilege THEN
      RAISE WARNING 'Could not revoke harbour_owner membership from harbour_platform; DBA must run REVOKE harbour_owner FROM harbour_platform';
    END;
  END IF;
  IF pg_has_role('harbour_app', 'harbour_owner', 'MEMBER') AND current_user <> 'harbour_app' THEN
    BEGIN
      REVOKE harbour_owner FROM harbour_app;
    EXCEPTION WHEN insufficient_privilege THEN
      RAISE WARNING 'Could not revoke harbour_owner membership from harbour_app; DBA must run REVOKE harbour_owner FROM harbour_app';
    END;
  END IF;
END
$$;

-- 2. Transfer ownership of all 6 domain schemas and all objects back to harbour_owner.
--    On Cloud SQL/RDS, the migration role must be a member of harbour_owner (or the DBA runs this migration).
DO $$
DECLARE
  v_schema text;
  v_obj record;
  v_schemas text[] := ARRAY['core', 'harbour', 'auction', 'ledger', 'sync', 'payments'];
BEGIN
  FOREACH v_schema IN ARRAY v_schemas LOOP
    IF EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = v_schema) THEN
      EXECUTE format('ALTER SCHEMA %I OWNER TO harbour_owner', v_schema);
    END IF;
  END LOOP;

  FOR v_obj IN
    SELECT schemaname, tablename
    FROM pg_tables
    WHERE schemaname = ANY(v_schemas)
    ORDER BY schemaname, tablename
  LOOP
    EXECUTE format('ALTER TABLE %I.%I OWNER TO harbour_owner', v_obj.schemaname, v_obj.tablename);
  END LOOP;

  FOR v_obj IN
    SELECT sequence_schema, sequence_name
    FROM information_schema.sequences
    WHERE sequence_schema = ANY(v_schemas)
    ORDER BY sequence_schema, sequence_name
  LOOP
    EXECUTE format('ALTER SEQUENCE %I.%I OWNER TO harbour_owner', v_obj.sequence_schema, v_obj.sequence_name);
  END LOOP;

  FOR v_obj IN
    SELECT table_schema, table_name
    FROM information_schema.views
    WHERE table_schema = ANY(v_schemas)
    ORDER BY table_schema, table_name
  LOOP
    EXECUTE format('ALTER VIEW %I.%I OWNER TO harbour_owner', v_obj.table_schema, v_obj.table_name);
  END LOOP;

  FOR v_obj IN
    SELECT n.nspname AS func_schema,
           p.proname AS func_name,
           pg_get_function_identity_arguments(p.oid) AS func_args
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = ANY(v_schemas)
      AND p.prokind IN ('f', 'p')
    ORDER BY n.nspname, p.proname
  LOOP
    EXECUTE format('ALTER FUNCTION %I.%I(%s) OWNER TO harbour_owner', v_obj.func_schema, v_obj.func_name, v_obj.func_args);
  END LOOP;
END
$$;

-- 3. Task B1: Switch ledger.v_journal_balance_audit to security_invoker so it respects caller RLS.
ALTER VIEW ledger.v_journal_balance_audit SET (security_invoker = true);

-- 4. Lock down default privileges and strip all prior broad grants from harbour_platform and PUBLIC.
REVOKE CREATE ON SCHEMA core, harbour, auction, ledger, sync, payments FROM harbour_platform, harbour_app, PUBLIC;
REVOKE ALL ON ALL TABLES IN SCHEMA core, harbour, auction, ledger, sync, payments FROM harbour_platform, PUBLIC;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA core, harbour, auction, ledger, sync, payments FROM harbour_platform, PUBLIC;
REVOKE TRIGGER ON ALL TABLES IN SCHEMA core, harbour, auction, ledger, sync, payments FROM harbour_platform, harbour_app, PUBLIC;

ALTER DEFAULT PRIVILEGES FOR ROLE harbour_owner IN SCHEMA core, harbour, auction, ledger, sync, payments
  REVOKE ALL ON TABLES FROM PUBLIC, harbour_platform, harbour_app;
ALTER DEFAULT PRIVILEGES FOR ROLE harbour_owner IN SCHEMA core, harbour, auction, ledger, sync, payments
  REVOKE ALL ON SEQUENCES FROM PUBLIC, harbour_platform, harbour_app;

-- Usage on schemas (no CREATE).
GRANT USAGE ON SCHEMA core, harbour, auction, ledger, sync, payments TO harbour_app, harbour_platform;

-- Re-assert append-only & migration-table protections for harbour_app and harbour_platform.
REVOKE UPDATE, DELETE, TRUNCATE, TRIGGER ON ledger.journals, ledger.entries FROM harbour_app, harbour_platform, PUBLIC;
REVOKE ALL ON core.schema_migrations FROM harbour_app, harbour_platform, PUBLIC;
REVOKE ALL ON core.otp_challenges, core.refresh_tokens, core.auth_rate_limits FROM harbour_app, PUBLIC;

-- Read-only helper functions (no CREATE/ALTER).
GRANT EXECUTE ON FUNCTION core.tenant_access_allowed(text) TO harbour_app, harbour_platform;
GRANT EXECUTE ON FUNCTION core.current_tenant_id() TO harbour_app, harbour_platform;
GRANT EXECUTE ON FUNCTION ledger.compute_canonical_payload(text, bigint, text, text, text, text, bigint, text) TO harbour_app, harbour_platform;
GRANT EXECUTE ON FUNCTION ledger.compute_canonical_sha256(text, bigint, text, text, text, text, bigint, text) TO harbour_app, harbour_platform;

-- 5. Enforce ENABLE + FORCE ROW LEVEL SECURITY on EVERY tenant-scoped table across all 6 schemas.
--    Only the 4 non-tenant/platform-only tables (otp_challenges, refresh_tokens, schema_migrations,
--    auth_rate_limits) are excluded from RLS.
DO $$
DECLARE
  v_tbl record;
BEGIN
  FOR v_tbl IN
    SELECT schemaname, tablename
    FROM pg_tables
    WHERE schemaname IN ('core', 'harbour', 'auction', 'ledger', 'sync', 'payments')
      AND NOT (schemaname = 'core' AND tablename IN ('otp_challenges', 'refresh_tokens', 'schema_migrations', 'auth_rate_limits'))
    ORDER BY schemaname, tablename
  LOOP
    EXECUTE format('ALTER TABLE %I.%I ENABLE ROW LEVEL SECURITY', v_tbl.schemaname, v_tbl.tablename);
    EXECUTE format('ALTER TABLE %I.%I FORCE ROW LEVEL SECURITY', v_tbl.schemaname, v_tbl.tablename);
  END LOOP;
END
$$;

-- 6. Explicit minimal grants + PERMISSIVE TO harbour_platform RLS policies (audited WithPlatform call sites).
--    No GRANT OPTION anywhere. No wildcard ALL privileges.

-- Helper macro pattern inline per table for exact auditability:

-- 6a. Platform-only tables (no RLS; already revoked from harbour_app)
GRANT SELECT, INSERT, UPDATE, DELETE ON core.otp_challenges TO harbour_platform;
GRANT SELECT, INSERT, UPDATE, DELETE ON core.refresh_tokens TO harbour_platform;
GRANT SELECT, DELETE ON core.auth_rate_limits TO harbour_platform;

-- 6b. Read-only cross-tenant access for export/admin/worker lookups (all remaining tenant-scoped tables)
DO $$
DECLARE
  v_tbl record;
BEGIN
  FOR v_tbl IN
    SELECT schemaname, tablename
    FROM pg_tables
    WHERE schemaname IN ('core', 'harbour', 'auction', 'ledger', 'sync', 'payments')
      AND NOT (schemaname = 'core' AND tablename IN ('otp_challenges', 'refresh_tokens', 'schema_migrations', 'auth_rate_limits'))
    ORDER BY schemaname, tablename
  LOOP
    EXECUTE format('GRANT SELECT ON %I.%I TO harbour_platform', v_tbl.schemaname, v_tbl.tablename);
    EXECUTE format('DROP POLICY IF EXISTS platform_select_%I ON %I.%I', v_tbl.tablename, v_tbl.schemaname, v_tbl.tablename);
    EXECUTE format(
      'CREATE POLICY platform_select_%I ON %I.%I FOR SELECT TO harbour_platform USING (true)',
      v_tbl.tablename, v_tbl.schemaname, v_tbl.tablename
    );
  END LOOP;
END
$$;

-- 6c. Explicit per-table write grants + WITH CHECK/USING policies matching audited WithPlatform(..., false) callers.

-- core.tenants: I, U (tenancy provision/suspend/reactivate/offboard, billing grace auto-suspend)
GRANT INSERT, UPDATE ON core.tenants TO harbour_platform;
DROP POLICY IF EXISTS platform_insert_tenants ON core.tenants;
CREATE POLICY platform_insert_tenants ON core.tenants FOR INSERT TO harbour_platform WITH CHECK (true);
DROP POLICY IF EXISTS platform_update_tenants ON core.tenants;
CREATE POLICY platform_update_tenants ON core.tenants FOR UPDATE TO harbour_platform USING (true) WITH CHECK (true);

-- core.users: I, U (bootstrap, super_admin create, profile/locale/consent/DPDP erase, session revocation)
GRANT INSERT, UPDATE ON core.users TO harbour_platform;
DROP POLICY IF EXISTS platform_insert_users ON core.users;
CREATE POLICY platform_insert_users ON core.users FOR INSERT TO harbour_platform WITH CHECK (true);
DROP POLICY IF EXISTS platform_update_users ON core.users;
CREATE POLICY platform_update_users ON core.users FOR UPDATE TO harbour_platform USING (true) WITH CHECK (true);

-- core.audit_logs: I only (common.WriteAudit during platform/billing/DPDP actions; append-only for platform)
GRANT INSERT ON core.audit_logs TO harbour_platform;
DROP POLICY IF EXISTS platform_insert_audit_logs ON core.audit_logs;
CREATE POLICY platform_insert_audit_logs ON core.audit_logs FOR INSERT TO harbour_platform WITH CHECK (true);

-- core.commission_policies: I (tenant provisioning)
GRANT INSERT ON core.commission_policies TO harbour_platform;
DROP POLICY IF EXISTS platform_insert_commission_policies ON core.commission_policies;
CREATE POLICY platform_insert_commission_policies ON core.commission_policies FOR INSERT TO harbour_platform WITH CHECK (true);

-- core.saas_subscriptions: I, U (provision, update plan, grace/suspension/paid transitions)
GRANT INSERT, UPDATE ON core.saas_subscriptions TO harbour_platform;
DROP POLICY IF EXISTS platform_insert_saas_subscriptions ON core.saas_subscriptions;
CREATE POLICY platform_insert_saas_subscriptions ON core.saas_subscriptions FOR INSERT TO harbour_platform WITH CHECK (true);
DROP POLICY IF EXISTS platform_update_saas_subscriptions ON core.saas_subscriptions;
CREATE POLICY platform_update_saas_subscriptions ON core.saas_subscriptions FOR UPDATE TO harbour_platform USING (true) WITH CHECK (true);

-- core.sessions: I, U (issue/revoke sessions)
GRANT INSERT, UPDATE ON core.sessions TO harbour_platform;
DROP POLICY IF EXISTS platform_insert_sessions ON core.sessions;
CREATE POLICY platform_insert_sessions ON core.sessions FOR INSERT TO harbour_platform WITH CHECK (true);
DROP POLICY IF EXISTS platform_update_sessions ON core.sessions;
CREATE POLICY platform_update_sessions ON core.sessions FOR UPDATE TO harbour_platform USING (true) WITH CHECK (true);

-- core.idempotency_keys: D (housekeeping delete of expired rows)
GRANT DELETE ON core.idempotency_keys TO harbour_platform;
DROP POLICY IF EXISTS platform_delete_idempotency_keys ON core.idempotency_keys;
CREATE POLICY platform_delete_idempotency_keys ON core.idempotency_keys FOR DELETE TO harbour_platform USING (true);

-- harbour.buyers: U (webhook buyer receipt updates unsettled_payables_paise / escrow_balance_paise)
GRANT UPDATE ON harbour.buyers TO harbour_platform;
DROP POLICY IF EXISTS platform_update_buyers ON harbour.buyers;
CREATE POLICY platform_update_buyers ON harbour.buyers FOR UPDATE TO harbour_platform USING (true) WITH CHECK (true);

-- auction.floors: I (tenant provisioning)
GRANT INSERT ON auction.floors TO harbour_platform;
DROP POLICY IF EXISTS platform_insert_floors ON auction.floors;
CREATE POLICY platform_insert_floors ON auction.floors FOR INSERT TO harbour_platform WITH CHECK (true);

-- auction.live_floor_state: I (tenant provisioning)
GRANT INSERT ON auction.live_floor_state TO harbour_platform;
DROP POLICY IF EXISTS platform_insert_live_floor_state ON auction.live_floor_state;
CREATE POLICY platform_insert_live_floor_state ON auction.live_floor_state FOR INSERT TO harbour_platform WITH CHECK (true);

-- auction.sessions: I (tenant provisioning)
GRANT INSERT ON auction.sessions TO harbour_platform;
DROP POLICY IF EXISTS platform_insert_sessions ON auction.sessions;
CREATE POLICY platform_insert_sessions ON auction.sessions FOR INSERT TO harbour_platform WITH CHECK (true);

-- auction.lots: U (housekeeping unsold carry-over sweep when dry-run is disabled)
GRANT UPDATE ON auction.lots TO harbour_platform;
DROP POLICY IF EXISTS platform_update_lots ON auction.lots;
CREATE POLICY platform_update_lots ON auction.lots FOR UPDATE TO harbour_platform USING (true) WITH CHECK (true);

-- ledger.accounts: I, U (tenant provisioning + webhook buyer receipt balance posting)
GRANT INSERT, UPDATE ON ledger.accounts TO harbour_platform;
DROP POLICY IF EXISTS platform_insert_accounts ON ledger.accounts;
CREATE POLICY platform_insert_accounts ON ledger.accounts FOR INSERT TO harbour_platform WITH CHECK (true);
DROP POLICY IF EXISTS platform_update_accounts ON ledger.accounts;
CREATE POLICY platform_update_accounts ON ledger.accounts FOR UPDATE TO harbour_platform USING (true) WITH CHECK (true);

-- ledger.heads: I, U (genesis head + advance hash-chain head on webhook receipt)
GRANT INSERT, UPDATE ON ledger.heads TO harbour_platform;
DROP POLICY IF EXISTS platform_insert_heads ON ledger.heads;
CREATE POLICY platform_insert_heads ON ledger.heads FOR INSERT TO harbour_platform WITH CHECK (true);
DROP POLICY IF EXISTS platform_update_heads ON ledger.heads;
CREATE POLICY platform_update_heads ON ledger.heads FOR UPDATE TO harbour_platform USING (true) WITH CHECK (true);

-- ledger.journals: I ONLY (append-only; U/D/T revoked above and blocked by trigger)
GRANT INSERT ON ledger.journals TO harbour_platform;
DROP POLICY IF EXISTS platform_insert_journals ON ledger.journals;
CREATE POLICY platform_insert_journals ON ledger.journals FOR INSERT TO harbour_platform WITH CHECK (true);

-- ledger.entries: I ONLY (append-only; U/D/T revoked above and blocked by trigger)
GRANT INSERT ON ledger.entries TO harbour_platform;
DROP POLICY IF EXISTS platform_insert_entries ON ledger.entries;
CREATE POLICY platform_insert_entries ON ledger.entries FOR INSERT TO harbour_platform WITH CHECK (true);

-- ledger.buyer_receipts: I ONLY (webhook buyer receipt)
GRANT INSERT ON ledger.buyer_receipts TO harbour_platform;
DROP POLICY IF EXISTS platform_insert_buyer_receipts ON ledger.buyer_receipts;
CREATE POLICY platform_insert_buyer_receipts ON ledger.buyer_receipts FOR INSERT TO harbour_platform WITH CHECK (true);

-- ledger.invoice_sequences: I, U (SaaS GST invoice numbering)
GRANT INSERT, UPDATE ON ledger.invoice_sequences TO harbour_platform;
DROP POLICY IF EXISTS platform_insert_invoice_sequences ON ledger.invoice_sequences;
CREATE POLICY platform_insert_invoice_sequences ON ledger.invoice_sequences FOR INSERT TO harbour_platform WITH CHECK (true);
DROP POLICY IF EXISTS platform_update_invoice_sequences ON ledger.invoice_sequences;
CREATE POLICY platform_update_invoice_sequences ON ledger.invoice_sequences FOR UPDATE TO harbour_platform USING (true) WITH CHECK (true);

-- ledger.gst_documents: I ONLY (SaaS GST invoice)
GRANT INSERT ON ledger.gst_documents TO harbour_platform;
DROP POLICY IF EXISTS platform_insert_gst_documents ON ledger.gst_documents;
CREATE POLICY platform_insert_gst_documents ON ledger.gst_documents FOR INSERT TO harbour_platform WITH CHECK (true);

-- ledger.gst_document_lines: I ONLY (SaaS GST invoice line)
GRANT INSERT ON ledger.gst_document_lines TO harbour_platform;
DROP POLICY IF EXISTS platform_insert_gst_document_lines ON ledger.gst_document_lines;
CREATE POLICY platform_insert_gst_document_lines ON ledger.gst_document_lines FOR INSERT TO harbour_platform WITH CHECK (true);

-- ledger.saas_invoices: I, U (generate / mark paid / mark overdue)
GRANT INSERT, UPDATE ON ledger.saas_invoices TO harbour_platform;
DROP POLICY IF EXISTS platform_insert_saas_invoices ON ledger.saas_invoices;
CREATE POLICY platform_insert_saas_invoices ON ledger.saas_invoices FOR INSERT TO harbour_platform WITH CHECK (true);
DROP POLICY IF EXISTS platform_update_saas_invoices ON ledger.saas_invoices;
CREATE POLICY platform_update_saas_invoices ON ledger.saas_invoices FOR UPDATE TO harbour_platform USING (true) WITH CHECK (true);

-- sync.outbox_events: U (worker SKIP LOCKED claim, retry, SENT/DEAD_LETTER update)
GRANT UPDATE ON sync.outbox_events TO harbour_platform;
DROP POLICY IF EXISTS platform_update_outbox_events ON sync.outbox_events;
CREATE POLICY platform_update_outbox_events ON sync.outbox_events FOR UPDATE TO harbour_platform USING (true) WITH CHECK (true);

-- payments.payment_intents: U (webhook capture, worker expiry sweep)
GRANT UPDATE ON payments.payment_intents TO harbour_platform;
DROP POLICY IF EXISTS platform_update_payment_intents ON payments.payment_intents;
CREATE POLICY platform_update_payment_intents ON payments.payment_intents FOR UPDATE TO harbour_platform USING (true) WITH CHECK (true);

-- payments.webhook_events: I ONLY (webhook deduplication log)
GRANT INSERT ON payments.webhook_events TO harbour_platform;
DROP POLICY IF EXISTS platform_insert_webhook_events ON payments.webhook_events;
CREATE POLICY platform_insert_webhook_events ON payments.webhook_events FOR INSERT TO harbour_platform WITH CHECK (true);
