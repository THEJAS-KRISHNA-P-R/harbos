-- HarbourOS Migration 025: Fail-Closed Fencing FK/Trigger & Non-Null Idempotency request_hash
-- Runs inside a single transaction via `harbourctl migrate` (executed by harbour_owner).
--
-- Notes:
--   * payments.payment_intents.provider_reference already carries a UNIQUE constraint in
--     017_beneficiary_bank_and_payments.sql:130 (which creates a unique B-tree index automatically),
--     so no redundant duplicate index is added here.
--   * core.idempotency_keys generic adoption for payout/receipt/reversal endpoints is deferred to docs/BACKLOG.md.

-- 1. Backfill any NULL/empty request_hash on existing auction.sale_allocations with a documented sentinel
--    that can never collide with a real 64-hex SHA-256 request hash, then enforce NOT NULL.
UPDATE auction.sale_allocations
SET request_hash = 'legacy-unhashed:' || allocation_id
WHERE request_hash IS NULL OR btrim(request_hash) = '';

ALTER TABLE auction.sale_allocations
  ALTER COLUMN request_hash SET NOT NULL;

-- 2. Verify no orphan/cross-tenant sale_allocations.session_id rows exist before adding composite FK.
DO $$
DECLARE
  v_orphans bigint;
BEGIN
  SELECT COUNT(*) INTO v_orphans
  FROM auction.sale_allocations a
  LEFT JOIN auction.sessions s
    ON s.tenant_id = a.tenant_id AND s.session_id = a.session_id
  WHERE s.session_id IS NULL;

  IF v_orphans > 0 THEN
    RAISE EXCEPTION 'MIGRATION_025_ABORT: % auction.sale_allocations row(s) reference missing or cross-tenant session_id', v_orphans;
  END IF;
END
$$;

-- 3. Composite uniqueness on auction.sessions(tenant_id, session_id) + composite FK from auction.sale_allocations.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'uq_auction_sessions_tenant_session'
      AND conrelid = 'auction.sessions'::regclass
  ) THEN
    ALTER TABLE auction.sessions
      ADD CONSTRAINT uq_auction_sessions_tenant_session UNIQUE (tenant_id, session_id);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'fk_sale_allocations_tenant_session'
      AND conrelid = 'auction.sale_allocations'::regclass
  ) THEN
    ALTER TABLE auction.sale_allocations
      ADD CONSTRAINT fk_sale_allocations_tenant_session
      FOREIGN KEY (tenant_id, session_id)
      REFERENCES auction.sessions (tenant_id, session_id);
  END IF;
END
$$;

-- 4. Fail-closed fencing trigger on BOTH INSERT and UPDATE.
CREATE OR REPLACE FUNCTION auction.enforce_fencing_token() RETURNS trigger
  LANGUAGE plpgsql AS $$
DECLARE
  v_session_token integer;
BEGIN
  IF NEW.fencing_token IS NULL OR NEW.fencing_token <= 0 THEN
    RAISE EXCEPTION 'MISSING_FENCING_TOKEN: allocation fencing_token must be a positive integer';
  END IF;

  SELECT fencing_token INTO v_session_token
  FROM auction.sessions
  WHERE session_id = NEW.session_id AND tenant_id = NEW.tenant_id;

  IF v_session_token IS NULL THEN
    RAISE EXCEPTION 'SESSION_NOT_FOUND_OR_CROSS_TENANT: session % not found for tenant %',
      NEW.session_id, NEW.tenant_id;
  END IF;

  IF NEW.fencing_token < v_session_token THEN
    RAISE EXCEPTION 'STALE_FENCING_TOKEN: allocation fencing_token (%) is older than session lease token (%)',
      NEW.fencing_token, v_session_token;
  END IF;

  RETURN NEW;
END;
$$;

ALTER FUNCTION auction.enforce_fencing_token() OWNER TO harbour_owner;

DROP TRIGGER IF EXISTS trg_allocations_fencing ON auction.sale_allocations;
CREATE TRIGGER trg_allocations_fencing
  BEFORE INSERT OR UPDATE ON auction.sale_allocations
  FOR EACH ROW EXECUTE FUNCTION auction.enforce_fencing_token();
