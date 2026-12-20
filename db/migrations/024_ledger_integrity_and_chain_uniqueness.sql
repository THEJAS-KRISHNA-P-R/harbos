-- HarbourOS Migration 024: DB-Enforced Double-Entry Completeness, Header Total Match & Hash-Chain Uniqueness
-- Runs inside a single transaction via `harbourctl migrate` (executed by harbour_owner).
--
-- Zero change to hash-chain format, journal/entry columns, split outputs, or API contracts.
-- Column types verified in 001_harbouros_schema.sql:
--   core.tenants.tenant_id      = text  (NOT uuid -> add '|' CHECK)
--   ledger.journals.journal_id  = text  (NOT uuid -> add '|' CHECK)
--   ledger.accounts.account_id  = text  (NOT uuid -> add '|' CHECK)
--
-- Genesis handling for UNIQUE (tenant_id, prev_row_hash):
--   Each tenant has its own independent chain starting at entry_seq = 1 with prev_row_hash = repeat('0', 64).
--   Because uniqueness is scoped to (tenant_id, prev_row_hash), every tenant may have at most one genesis
--   child (entry_seq = 1), and every subsequent entry uniquely consumes its parent's row_hash (no forks).

-- 1. Pre-flight data integrity gate: fail closed and report violations before applying constraints.
DO $$
DECLARE
  v_bad_journals bigint;
  v_dup_prev bigint;
  v_dup_hash bigint;
  v_bad_pipe bigint;
BEGIN
  SELECT COUNT(*) INTO v_bad_journals
  FROM ledger.journals j
  LEFT JOIN (
    SELECT
      tenant_id,
      journal_id,
      COUNT(*) AS entry_count,
      COALESCE(SUM(CASE WHEN direction = 'D' THEN amount_paise ELSE 0 END), 0) AS sum_d,
      COALESCE(SUM(CASE WHEN direction = 'C' THEN amount_paise ELSE 0 END), 0) AS sum_c
    FROM ledger.entries
    GROUP BY tenant_id, journal_id
  ) e ON e.tenant_id = j.tenant_id AND e.journal_id = j.journal_id
  WHERE COALESCE(e.entry_count, 0) < 2
     OR COALESCE(e.sum_d, 0) <> COALESCE(e.sum_c, 0)
     OR COALESCE(e.sum_d, 0) <> j.total_amount_paise;

  IF v_bad_journals > 0 THEN
    RAISE EXCEPTION 'MIGRATION_024_ABORT: % existing journal(s) violate count>=2, sum_debit=sum_credit, or sum_debit=total_amount_paise; inspect ledger.v_journal_balance_audit before retrying', v_bad_journals;
  END IF;

  SELECT COUNT(*) INTO v_dup_prev
  FROM (
    SELECT tenant_id, prev_row_hash
    FROM ledger.entries
    GROUP BY tenant_id, prev_row_hash
    HAVING COUNT(*) > 1
  ) d;
  IF v_dup_prev > 0 THEN
    RAISE EXCEPTION 'MIGRATION_024_ABORT: % duplicate (tenant_id, prev_row_hash) fork(s) detected in ledger.entries', v_dup_prev;
  END IF;

  SELECT COUNT(*) INTO v_dup_hash
  FROM (
    SELECT tenant_id, row_hash
    FROM ledger.entries
    GROUP BY tenant_id, row_hash
    HAVING COUNT(*) > 1
  ) d;
  IF v_dup_hash > 0 THEN
    RAISE EXCEPTION 'MIGRATION_024_ABORT: % duplicate (tenant_id, row_hash) collision(s) detected in ledger.entries', v_dup_hash;
  END IF;

  SELECT
    (SELECT COUNT(*) FROM core.tenants WHERE position('|' IN tenant_id) > 0) +
    (SELECT COUNT(*) FROM ledger.journals WHERE position('|' IN journal_id) > 0) +
    (SELECT COUNT(*) FROM ledger.accounts WHERE position('|' IN account_id) > 0)
  INTO v_bad_pipe;
  IF v_bad_pipe > 0 THEN
    RAISE EXCEPTION 'MIGRATION_024_ABORT: % identifier(s) contain the canonical hash delimiter "|"', v_bad_pipe;
  END IF;
END
$$;

-- 2. Upgrade deferred double-entry balance trigger to also verify sum_debit == ledger.journals.total_amount_paise.
CREATE OR REPLACE FUNCTION ledger.enforce_journal_balance_at_commit() RETURNS trigger
  LANGUAGE plpgsql AS $$
DECLARE
  v_count bigint;
  v_sum_d bigint;
  v_sum_c bigint;
  v_total bigint;
BEGIN
  SELECT total_amount_paise INTO v_total
  FROM ledger.journals
  WHERE tenant_id = NEW.tenant_id AND journal_id = NEW.journal_id;

  IF v_total IS NULL THEN
    RAISE EXCEPTION 'UNBALANCED_JOURNAL_VIOLATION: journal % missing for tenant %', NEW.journal_id, NEW.tenant_id;
  END IF;

  SELECT
    COUNT(*),
    COALESCE(SUM(CASE WHEN direction = 'D' THEN amount_paise ELSE 0 END), 0),
    COALESCE(SUM(CASE WHEN direction = 'C' THEN amount_paise ELSE 0 END), 0)
  INTO v_count, v_sum_d, v_sum_c
  FROM ledger.entries
  WHERE tenant_id = NEW.tenant_id AND journal_id = NEW.journal_id;

  IF v_count < 2 OR v_sum_d <> v_sum_c OR v_sum_d <> v_total THEN
    RAISE EXCEPTION 'UNBALANCED_JOURNAL_VIOLATION: journal % has count=%, sum_debit=%, sum_credit=%, header_total=%',
      NEW.journal_id, v_count, v_sum_d, v_sum_c, v_total;
  END IF;
  RETURN NULL;
END;
$$;

-- Existing trigger on ledger.entries remains; add companion deferred constraint trigger on ledger.journals
-- so inserting an orphan journal with ZERO entries fails at COMMIT.
DROP TRIGGER IF EXISTS trg_enforce_journal_balance ON ledger.entries;
CREATE CONSTRAINT TRIGGER trg_enforce_journal_balance
  AFTER INSERT ON ledger.entries
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  EXECUTE FUNCTION ledger.enforce_journal_balance_at_commit();

DROP TRIGGER IF EXISTS trg_enforce_journal_has_entries ON ledger.journals;
CREATE CONSTRAINT TRIGGER trg_enforce_journal_has_entries
  AFTER INSERT ON ledger.journals
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  EXECUTE FUNCTION ledger.enforce_journal_balance_at_commit();

-- Ensure ownership stays with harbour_owner.
ALTER FUNCTION ledger.enforce_journal_balance_at_commit() OWNER TO harbour_owner;

-- 3. Unambiguous canonical delimiter guard for text ID columns included in the SHA-256 chain payload.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_tenants_id_no_pipe' AND conrelid = 'core.tenants'::regclass) THEN
    ALTER TABLE core.tenants ADD CONSTRAINT chk_tenants_id_no_pipe CHECK (position('|' IN tenant_id) = 0);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_journals_id_no_pipe' AND conrelid = 'ledger.journals'::regclass) THEN
    ALTER TABLE ledger.journals ADD CONSTRAINT chk_journals_id_no_pipe CHECK (position('|' IN journal_id) = 0);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_accounts_id_no_pipe' AND conrelid = 'ledger.accounts'::regclass) THEN
    ALTER TABLE ledger.accounts ADD CONSTRAINT chk_accounts_id_no_pipe CHECK (position('|' IN account_id) = 0);
  END IF;
  -- Non-genesis entries may never point back to the 64-zero genesis prev_row_hash.
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_entries_genesis_only_seq1' AND conrelid = 'ledger.entries'::regclass) THEN
    ALTER TABLE ledger.entries ADD CONSTRAINT chk_entries_genesis_only_seq1
      CHECK (entry_seq = 1 OR prev_row_hash <> repeat('0', 64));
  END IF;
END
$$;

-- 4. Linear hash-chain uniqueness constraints (prevent forks / duplicate links even on raw SQL bypassing ledger.heads lock).
CREATE UNIQUE INDEX IF NOT EXISTS idx_entries_tenant_prev_row_hash_unique
  ON ledger.entries (tenant_id, prev_row_hash);

CREATE UNIQUE INDEX IF NOT EXISTS idx_entries_tenant_row_hash_unique
  ON ledger.entries (tenant_id, row_hash);
