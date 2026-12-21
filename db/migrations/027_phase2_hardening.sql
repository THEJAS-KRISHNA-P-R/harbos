-- HarbourOS Migration 027: Phase 2 Security, Fencing, Webhook Quarantine, OTP Rate Limits & Reconciliation
-- Runs inside a single transaction via `harbourctl migrate` (executed by harbour_owner).

-- 1. Fail-closed fencing trigger: reject missing, stale, OR EXPIRED leases on INSERT/UPDATE.
CREATE OR REPLACE FUNCTION auction.enforce_fencing_token() RETURNS trigger
  LANGUAGE plpgsql AS $$
DECLARE
  v_session_token integer;
  v_lease_expires_at text;
  v_expires_ts timestamptz;
BEGIN
  IF NEW.fencing_token IS NULL OR NEW.fencing_token <= 0 THEN
    RAISE EXCEPTION 'MISSING_FENCING_TOKEN: allocation fencing_token must be a positive integer';
  END IF;

  SELECT fencing_token, lease_expires_at
    INTO v_session_token, v_lease_expires_at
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

  IF v_lease_expires_at IS NULL OR btrim(v_lease_expires_at) = '' THEN
    RAISE EXCEPTION 'LEASE_EXPIRED: session % has no valid lease_expires_at', NEW.session_id;
  END IF;

  BEGIN
    v_expires_ts := v_lease_expires_at::timestamptz;
  EXCEPTION WHEN others THEN
    RAISE EXCEPTION 'LEASE_EXPIRED: session % has unparseable lease_expires_at (%)', NEW.session_id, v_lease_expires_at;
  END;

  IF now() > v_expires_ts THEN
    RAISE EXCEPTION 'LEASE_EXPIRED: session % lease expired at %', NEW.session_id, v_expires_ts;
  END IF;

  RETURN NEW;
END;
$$;

ALTER FUNCTION auction.enforce_fencing_token() OWNER TO harbour_owner;

-- 2. Quarantine status & audit columns on payments.webhook_events (reprocessing is manual & audited).
ALTER TABLE payments.webhook_events
  DROP CONSTRAINT IF EXISTS webhook_events_processing_status_check;

ALTER TABLE payments.webhook_events
  ADD CONSTRAINT webhook_events_processing_status_check
  CHECK (processing_status IN ('PROCESSED', 'IGNORED', 'FAILED', 'FAILED_AMOUNT_MISMATCH', 'REPROCESSED'));

ALTER TABLE payments.webhook_events
  ADD COLUMN IF NOT EXISTS quarantine_reason text,
  ADD COLUMN IF NOT EXISTS expected_amount_paise bigint,
  ADD COLUMN IF NOT EXISTS received_amount_paise bigint,
  ADD COLUMN IF NOT EXISTS raw_payload jsonb,
  ADD COLUMN IF NOT EXISTS reprocessed_by_user_id text,
  ADD COLUMN IF NOT EXISTS reprocessed_at timestamptz;

GRANT UPDATE ON payments.webhook_events TO harbour_app, harbour_platform;

DROP POLICY IF EXISTS platform_update_webhook_events ON payments.webhook_events;
CREATE POLICY platform_update_webhook_events ON payments.webhook_events
  FOR UPDATE TO harbour_platform
  USING (true)
  WITH CHECK (true);

-- 3. Buyer receipts: add canonical bank_utr column and enforce UNIQUE (tenant_id, bank_utr).
--    Aborts with explicit duplicate report if existing rows violate uniqueness (zero silent data loss).
ALTER TABLE ledger.buyer_receipts
  ADD COLUMN IF NOT EXISTS bank_utr text;

DO $$
DECLARE
  v_dups bigint;
BEGIN
  SELECT COUNT(*) INTO v_dups
  FROM (
    SELECT tenant_id, bank_utr
    FROM ledger.buyer_receipts
    WHERE bank_utr IS NOT NULL AND btrim(bank_utr) <> ''
    GROUP BY tenant_id, bank_utr
    HAVING COUNT(*) > 1
  ) d;

  IF v_dups > 0 THEN
    RAISE EXCEPTION 'MIGRATION_027_ABORT: % duplicate (tenant_id, bank_utr) group(s) found in ledger.buyer_receipts; deduplicate before re-running', v_dups;
  END IF;
END
$$;

CREATE UNIQUE INDEX IF NOT EXISTS idx_buyer_receipts_tenant_bank_utr
  ON ledger.buyer_receipts (tenant_id, bank_utr)
  WHERE bank_utr IS NOT NULL AND btrim(bank_utr) <> '';

-- 4. Trip settlements: additive crew_remainder_paise column (remainder goes to boat owner net so conservation is exact).
ALTER TABLE harbour.trip_settlements
  ADD COLUMN IF NOT EXISTS crew_remainder_paise bigint NOT NULL DEFAULT 0
  CHECK (crew_remainder_paise >= 0);

-- 5. Platform-only OTP rate limits, failed verification lockout log, and SMS daily cap overrides (no tenant_id; revoked from harbour_app).
CREATE TABLE IF NOT EXISTS core.otp_send_events (
  event_id text PRIMARY KEY,
  phone_e164 text NOT NULL,
  client_ip text NOT NULL,
  sent_at timestamptz NOT NULL DEFAULT now(),
  sent_date date NOT NULL DEFAULT (now() AT TIME ZONE 'UTC')::date
);

CREATE INDEX IF NOT EXISTS idx_otp_send_events_phone_sent
  ON core.otp_send_events (phone_e164, sent_at DESC);
CREATE INDEX IF NOT EXISTS idx_otp_send_events_ip_sent
  ON core.otp_send_events (client_ip, sent_at DESC);
CREATE INDEX IF NOT EXISTS idx_otp_send_events_date
  ON core.otp_send_events (sent_date);

CREATE TABLE IF NOT EXISTS core.otp_verify_failures (
  failure_id text PRIMARY KEY,
  phone_e164 text NOT NULL,
  client_ip text NOT NULL,
  failed_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_otp_verify_failures_phone_failed
  ON core.otp_verify_failures (phone_e164, failed_at DESC);

CREATE TABLE IF NOT EXISTS core.sms_daily_overrides (
  override_date date PRIMARY KEY,
  extra_quota integer NOT NULL CHECK (extra_quota >= 0),
  reason text NOT NULL,
  actor_user_id text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE core.otp_send_events OWNER TO harbour_owner;
ALTER TABLE core.otp_verify_failures OWNER TO harbour_owner;
ALTER TABLE core.sms_daily_overrides OWNER TO harbour_owner;

REVOKE ALL ON core.otp_send_events, core.otp_verify_failures, core.sms_daily_overrides FROM PUBLIC, harbour_app;
GRANT SELECT, INSERT, DELETE ON core.otp_send_events, core.otp_verify_failures TO harbour_platform;
GRANT SELECT, INSERT, UPDATE, DELETE ON core.sms_daily_overrides TO harbour_platform;

-- 6. Hourly payment-to-ledger reconciliation run history (tenant-scoped; mitigates forged-receipt risk).
CREATE TABLE IF NOT EXISTS payments.reconciliation_runs (
  run_id text PRIMARY KEY,
  tenant_id text NOT NULL REFERENCES core.tenants(tenant_id) ON DELETE CASCADE,
  status text NOT NULL CHECK (status IN ('OK', 'DISCREPANCY')),
  amount_mismatches integer NOT NULL DEFAULT 0 CHECK (amount_mismatches >= 0),
  receipts_without_intent integer NOT NULL DEFAULT 0 CHECK (receipts_without_intent >= 0),
  captured_without_journal integer NOT NULL DEFAULT 0 CHECK (captured_without_journal >= 0),
  journals_without_source integer NOT NULL DEFAULT 0 CHECK (journals_without_source >= 0),
  details_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  checked_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_reconciliation_runs_tenant_checked
  ON payments.reconciliation_runs (tenant_id, checked_at DESC);

ALTER TABLE payments.reconciliation_runs OWNER TO harbour_owner;
ALTER TABLE payments.reconciliation_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE payments.reconciliation_runs FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation_reconciliation_runs ON payments.reconciliation_runs;
CREATE POLICY tenant_isolation_reconciliation_runs ON payments.reconciliation_runs
  USING (core.tenant_access_allowed(tenant_id))
  WITH CHECK (core.tenant_access_allowed(tenant_id));

DROP POLICY IF EXISTS platform_select_reconciliation_runs ON payments.reconciliation_runs;
CREATE POLICY platform_select_reconciliation_runs ON payments.reconciliation_runs
  FOR SELECT TO harbour_platform
  USING (true);

DROP POLICY IF EXISTS platform_insert_reconciliation_runs ON payments.reconciliation_runs;
CREATE POLICY platform_insert_reconciliation_runs ON payments.reconciliation_runs
  FOR INSERT TO harbour_platform
  WITH CHECK (true);

REVOKE ALL ON payments.reconciliation_runs FROM PUBLIC, harbour_app, harbour_platform;
GRANT SELECT, INSERT ON payments.reconciliation_runs TO harbour_app, harbour_platform;

-- 7. Ensure harbour_app can execute generic idempotency reservation inside tenant-scoped RLS transactions.
GRANT SELECT, INSERT, UPDATE ON core.idempotency_keys TO harbour_app;
