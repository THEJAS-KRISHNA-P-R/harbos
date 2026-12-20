-- HarbourOS Migration 022: Re-assert Append-Only Ledger Privileges & Triggers
-- Ensures neither harbour_app nor harbour_platform (nor PUBLIC) holds UPDATE, DELETE,
-- or TRUNCATE on ledger.journals or ledger.entries, and guarantees append-only triggers
-- exist idempotently. Note: in RLS_PLATFORM_MODE=owner (managed Postgres where BYPASSRLS
-- cannot be granted), table ownership is transferred to harbour_platform by
-- `harbourctl apply-owner-rls`; see docs/ARCHITECTURE.md for that trade-off.

REVOKE UPDATE, DELETE, TRUNCATE ON ledger.journals, ledger.entries FROM harbour_app, harbour_platform, PUBLIC;

CREATE OR REPLACE FUNCTION ledger.forbid_mutation() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'APPEND_ONLY_VIOLATION: table %.% is strictly append-only under Act 16 of 2021', TG_TABLE_SCHEMA, TG_TABLE_NAME;
END;
$$;

DROP TRIGGER IF EXISTS trg_journals_immutable ON ledger.journals;
CREATE TRIGGER trg_journals_immutable
  BEFORE UPDATE OR DELETE ON ledger.journals
  FOR EACH ROW EXECUTE FUNCTION ledger.forbid_mutation();

DROP TRIGGER IF EXISTS trg_entries_immutable ON ledger.entries;
CREATE TRIGGER trg_entries_immutable
  BEFORE UPDATE OR DELETE ON ledger.entries
  FOR EACH ROW EXECUTE FUNCTION ledger.forbid_mutation();

DROP TRIGGER IF EXISTS trg_journals_no_truncate ON ledger.journals;
CREATE TRIGGER trg_journals_no_truncate
  BEFORE TRUNCATE ON ledger.journals
  EXECUTE FUNCTION ledger.forbid_mutation();

DROP TRIGGER IF EXISTS trg_entries_no_truncate ON ledger.entries;
CREATE TRIGGER trg_entries_no_truncate
  BEFORE TRUNCATE ON ledger.entries
  EXECUTE FUNCTION ledger.forbid_mutation();
