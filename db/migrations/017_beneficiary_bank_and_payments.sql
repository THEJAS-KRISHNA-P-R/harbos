-- HarbourOS Migration 017: Encrypted Beneficiary Bank Accounts, Server-Side Payout Lifecycle, and Real Payment Intents (Phase 2)
-- All new tenant-scoped tables enforce ENABLE + FORCE ROW LEVEL SECURITY with core.tenant_access_allowed(tenant_id).

CREATE SCHEMA IF NOT EXISTS payments;
GRANT USAGE ON SCHEMA payments TO harbour_app;
GRANT USAGE ON SCHEMA payments TO harbour_platform;

-- ============================================================================
-- 1. harbour.beneficiary_bank_accounts (Encrypted at rest via APP_ENCRYPTION_KEY)
-- Covers fishermen, auctioneers, HMS fund, and co-op society pool.
-- ============================================================================
CREATE TABLE IF NOT EXISTS harbour.beneficiary_bank_accounts (
  bank_account_id text PRIMARY KEY,
  tenant_id text NOT NULL REFERENCES core.tenants(tenant_id) ON DELETE CASCADE,
  beneficiary_type text NOT NULL CHECK (beneficiary_type IN ('FISHERMAN', 'AUCTIONEER', 'HMS', 'COOP')),
  beneficiary_entity_id text NOT NULL,
  holder_name text NOT NULL,
  ifsc_code text NOT NULL,
  account_number_ciphertext text NOT NULL,
  account_number_masked text NOT NULL,
  account_number_hash text NOT NULL,
  bank_name text,
  branch_name text,
  verification_status text NOT NULL DEFAULT 'PENDING'
    CHECK (verification_status IN ('PENDING', 'PENDING_SECOND_APPROVAL', 'VERIFIED', 'FAILED', 'REJECTED', 'ERASED')),
  verification_method text
    CHECK (verification_method IS NULL OR verification_method IN ('PENNY_DROP', 'DUAL_OPERATOR_MANUAL')),
  verified_at timestamptz,
  provider_validation_ref text,
  primary_verified_by_user_id text,
  primary_verified_at timestamptz,
  secondary_verified_by_user_id text,
  secondary_verified_at timestamptz,
  verification_notes text,
  is_active boolean NOT NULL DEFAULT true,
  erased_at timestamptz,
  created_by_user_id text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE harbour.beneficiary_bank_accounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE harbour.beneficiary_bank_accounts FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation_beneficiary_bank_accounts ON harbour.beneficiary_bank_accounts;
CREATE POLICY tenant_isolation_beneficiary_bank_accounts ON harbour.beneficiary_bank_accounts
  USING (core.tenant_access_allowed(tenant_id))
  WITH CHECK (core.tenant_access_allowed(tenant_id));

GRANT SELECT, INSERT, UPDATE ON harbour.beneficiary_bank_accounts TO harbour_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON harbour.beneficiary_bank_accounts TO harbour_platform;

CREATE INDEX IF NOT EXISTS idx_beneficiary_bank_accounts_lookup
  ON harbour.beneficiary_bank_accounts (tenant_id, beneficiary_type, beneficiary_entity_id, is_active, verification_status);

CREATE INDEX IF NOT EXISTS idx_beneficiary_bank_accounts_tenant_created
  ON harbour.beneficiary_bank_accounts (tenant_id, created_at DESC);

-- ============================================================================
-- 2. Payout batch & item lifecycle + multi-beneficiary + compensating journals
-- ============================================================================
ALTER TABLE ledger.journals DROP CONSTRAINT IF EXISTS journals_reference_type_check;
ALTER TABLE ledger.journals ADD CONSTRAINT journals_reference_type_check CHECK (reference_type IN (
  'SALE_ALLOCATION',
  'REVERSAL',
  'PAYOUT_BATCH',
  'PAYOUT_REVERSAL',
  'BONUS_RELEASE',
  'BUYER_RECEIPT'
));

ALTER TABLE ledger.payout_batches DROP CONSTRAINT IF EXISTS payout_batches_status_check;
ALTER TABLE ledger.payout_batches ADD CONSTRAINT payout_batches_status_check CHECK (status IN (
  'GENERATED',
  'SUBMITTED',
  'PARTIALLY_RECONCILED',
  'RECONCILED',
  'GENERATED_CSV',
  'RECONCILED_UTR'
));

ALTER TABLE ledger.payout_batches
  ADD COLUMN IF NOT EXISTS lifecycle_state text NOT NULL DEFAULT 'GENERATED'
    CHECK (lifecycle_state IN ('GENERATED', 'SUBMITTED', 'PARTIALLY_RECONCILED', 'RECONCILED')),
  ADD COLUMN IF NOT EXISTS submitted_at text,
  ADD COLUMN IF NOT EXISTS submitted_by_user_id text,
  ADD COLUMN IF NOT EXISTS exported_format text,
  ADD COLUMN IF NOT EXISTS exported_at text,
  ADD COLUMN IF NOT EXISTS retry_of_batch_id text REFERENCES ledger.payout_batches(batch_id);

UPDATE ledger.payout_batches
SET lifecycle_state = CASE
  WHEN status IN ('RECONCILED', 'RECONCILED_UTR') THEN 'RECONCILED'
  WHEN status = 'PARTIALLY_RECONCILED' THEN 'PARTIALLY_RECONCILED'
  WHEN status = 'SUBMITTED' THEN 'SUBMITTED'
  ELSE 'GENERATED'
END;

ALTER TABLE ledger.payout_batch_items
  ALTER COLUMN fisherman_id DROP NOT NULL;

ALTER TABLE ledger.payout_batch_items
  ADD COLUMN IF NOT EXISTS beneficiary_type text NOT NULL DEFAULT 'FISHERMAN'
    CHECK (beneficiary_type IN ('FISHERMAN', 'AUCTIONEER', 'HMS', 'COOP')),
  ADD COLUMN IF NOT EXISTS beneficiary_entity_id text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS bank_account_id text REFERENCES harbour.beneficiary_bank_accounts(bank_account_id),
  ADD COLUMN IF NOT EXISTS item_status text NOT NULL DEFAULT 'PENDING'
    CHECK (item_status IN ('PENDING', 'PAID', 'FAILED', 'RETURNED')),
  ADD COLUMN IF NOT EXISTS item_utr text,
  ADD COLUMN IF NOT EXISTS failure_reason text,
  ADD COLUMN IF NOT EXISTS compensating_journal_id text REFERENCES ledger.journals(journal_id),
  ADD COLUMN IF NOT EXISTS retried_in_batch_id text REFERENCES ledger.payout_batches(batch_id),
  ADD COLUMN IF NOT EXISTS reconciled_at text;

UPDATE ledger.payout_batch_items
SET beneficiary_entity_id = COALESCE(NULLIF(beneficiary_entity_id, ''), fisherman_id, account_id)
WHERE beneficiary_entity_id = '';

CREATE INDEX IF NOT EXISTS idx_payout_batch_items_batch_status
  ON ledger.payout_batch_items (tenant_id, batch_id, item_status);

-- ============================================================================
-- 3. payments.payment_intents & payments.webhook_events (Buyer Escrow Top-Ups)
-- ============================================================================
CREATE TABLE IF NOT EXISTS payments.payment_intents (
  intent_id text PRIMARY KEY,
  tenant_id text NOT NULL REFERENCES core.tenants(tenant_id) ON DELETE CASCADE,
  buyer_id text NOT NULL REFERENCES harbour.buyers(buyer_id) ON DELETE CASCADE,
  provider text NOT NULL CHECK (provider IN ('razorpay', 'local_test', 'RAZORPAY', 'LOCAL_TEST')),
  provider_reference text NOT NULL UNIQUE,
  channel text NOT NULL CHECK (channel IN ('UPI_QR', 'PAYMENT_LINK', 'VIRTUAL_ACCOUNT')),
  amount_paise bigint NOT NULL CHECK (amount_paise > 0),
  currency text NOT NULL DEFAULT 'INR',
  status text NOT NULL DEFAULT 'PENDING'
    CHECK (status IN ('PENDING', 'CAPTURED', 'FAILED', 'EXPIRED')),
  payment_url text,
  upi_intent_uri text,
  virtual_account_number text,
  virtual_account_ifsc text,
  provider_payment_id text,
  provider_utr text,
  receipt_id text,
  journal_id text,
  failure_reason text,
  expires_at timestamptz,
  captured_at timestamptz,
  created_by_user_id text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE payments.payment_intents ENABLE ROW LEVEL SECURITY;
ALTER TABLE payments.payment_intents FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation_payment_intents ON payments.payment_intents;
CREATE POLICY tenant_isolation_payment_intents ON payments.payment_intents
  USING (core.tenant_access_allowed(tenant_id))
  WITH CHECK (core.tenant_access_allowed(tenant_id));

GRANT SELECT, INSERT, UPDATE ON payments.payment_intents TO harbour_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON payments.payment_intents TO harbour_platform;

CREATE INDEX IF NOT EXISTS idx_payment_intents_tenant_buyer
  ON payments.payment_intents (tenant_id, buyer_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_payment_intents_pending_reconcile
  ON payments.payment_intents (status, created_at ASC)
  WHERE status = 'PENDING';

CREATE TABLE IF NOT EXISTS payments.webhook_events (
  webhook_event_id text PRIMARY KEY,
  tenant_id text NOT NULL REFERENCES core.tenants(tenant_id) ON DELETE CASCADE,
  provider text NOT NULL,
  provider_event_id text NOT NULL,
  event_type text NOT NULL,
  intent_id text REFERENCES payments.payment_intents(intent_id),
  payload_hash text NOT NULL,
  processing_status text NOT NULL DEFAULT 'PROCESSED'
    CHECK (processing_status IN ('PROCESSED', 'IGNORED', 'FAILED')),
  processed_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, provider, provider_event_id)
);

ALTER TABLE payments.webhook_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE payments.webhook_events FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation_webhook_events ON payments.webhook_events;
CREATE POLICY tenant_isolation_webhook_events ON payments.webhook_events
  USING (core.tenant_access_allowed(tenant_id))
  WITH CHECK (core.tenant_access_allowed(tenant_id));

GRANT SELECT, INSERT ON payments.webhook_events TO harbour_app;
GRANT SELECT, INSERT, DELETE ON payments.webhook_events TO harbour_platform;
