-- HarbourOS Migration 020: Phase 4 Operations — User/Tenant Lifecycle, DLT Notification Templates, GST Documents & Mode A SaaS Billing

-- 1. Operator session revocation timestamp (invalidates active JWTs immediately)
ALTER TABLE core.users
  ADD COLUMN IF NOT EXISTS sessions_revoked_at TEXT;

-- 2. Tenant lifecycle (ACTIVE / SUSPENDED read-only / OFFBOARDED) and GST supplier identity
ALTER TABLE core.tenants
  ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'ACTIVE',
  ADD COLUMN IF NOT EXISTS suspended_at TEXT,
  ADD COLUMN IF NOT EXISTS suspension_reason TEXT,
  ADD COLUMN IF NOT EXISTS offboarded_at TEXT,
  ADD COLUMN IF NOT EXISTS gstin TEXT,
  ADD COLUMN IF NOT EXISTS state_code TEXT NOT NULL DEFAULT '32',
  ADD COLUMN IF NOT EXISTS legal_name TEXT,
  ADD COLUMN IF NOT EXISTS registered_address TEXT;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'tenants_status_check'
      AND conrelid = 'core.tenants'::regclass
  ) THEN
    ALTER TABLE core.tenants
      ADD CONSTRAINT tenants_status_check
      CHECK (status IN ('ACTIVE', 'SUSPENDED', 'OFFBOARDED'));
  END IF;
END $$;

-- 3. Policy HSN/SAC & SaaS GST metadata
ALTER TABLE core.commission_policies
  ADD COLUMN IF NOT EXISTS buyer_fee_sac_code TEXT NOT NULL DEFAULT '996211',
  ADD COLUMN IF NOT EXISTS fish_hsn_code TEXT NOT NULL DEFAULT '0302',
  ADD COLUMN IF NOT EXISTS saas_sac_code TEXT NOT NULL DEFAULT '998314',
  ADD COLUMN IF NOT EXISTS saas_gst_rate_bps INTEGER NOT NULL DEFAULT 1800;

-- 4. Buyer place-of-supply state code (default Kerala = '32')
ALTER TABLE harbour.buyers
  ADD COLUMN IF NOT EXISTS state_code TEXT NOT NULL DEFAULT '32';

-- 5. DLT Notification Templates Registry (SMS & WhatsApp, EN & ML Unicode)
CREATE TABLE IF NOT EXISTS core.notification_templates (
  template_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES core.tenants(tenant_id) ON DELETE CASCADE,
  template_code TEXT NOT NULL,
  channel TEXT NOT NULL CHECK (channel IN ('SMS', 'WHATSAPP')),
  dlt_template_id TEXT NOT NULL,
  sender_id TEXT NOT NULL,
  locale TEXT NOT NULL CHECK (locale IN ('en', 'ml')),
  is_unicode BOOLEAN NOT NULL DEFAULT false,
  body_template TEXT NOT NULL,
  variables_json TEXT NOT NULL DEFAULT '[]',
  is_active BOOLEAN NOT NULL DEFAULT true,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (tenant_id, template_code, channel, locale)
);

ALTER TABLE core.notification_templates ENABLE ROW LEVEL SECURITY;
ALTER TABLE core.notification_templates FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation_core_notification_templates ON core.notification_templates;
CREATE POLICY tenant_isolation_core_notification_templates ON core.notification_templates
  USING (core.tenant_access_allowed(tenant_id))
  WITH CHECK (core.tenant_access_allowed(tenant_id));

GRANT SELECT, INSERT, UPDATE, DELETE ON core.notification_templates TO harbour_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON core.notification_templates TO harbour_platform;

CREATE INDEX IF NOT EXISTS idx_notification_templates_lookup
  ON core.notification_templates (tenant_id, template_code, channel, locale);

-- 6. Gap-free, concurrency-safe FY invoice numbering series per tenant & document type
CREATE TABLE IF NOT EXISTS ledger.invoice_sequences (
  sequence_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES core.tenants(tenant_id) ON DELETE CASCADE,
  doc_type TEXT NOT NULL CHECK (doc_type IN ('TAX_INVOICE', 'BILL_OF_SUPPLY', 'SAAS_TAX_INVOICE')),
  financial_year TEXT NOT NULL,
  prefix TEXT NOT NULL,
  last_seq INTEGER NOT NULL DEFAULT 0 CHECK (last_seq >= 0),
  updated_at TEXT NOT NULL,
  UNIQUE (tenant_id, doc_type, financial_year)
);

ALTER TABLE ledger.invoice_sequences ENABLE ROW LEVEL SECURITY;
ALTER TABLE ledger.invoice_sequences FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation_ledger_invoice_sequences ON ledger.invoice_sequences;
CREATE POLICY tenant_isolation_ledger_invoice_sequences ON ledger.invoice_sequences
  USING (core.tenant_access_allowed(tenant_id))
  WITH CHECK (core.tenant_access_allowed(tenant_id));

GRANT SELECT, INSERT, UPDATE, DELETE ON ledger.invoice_sequences TO harbour_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ledger.invoice_sequences TO harbour_platform;

-- 7. GST Tax Invoices, Bills of Supply & SaaS Platform Invoices (shared GST engine)
CREATE TABLE IF NOT EXISTS ledger.gst_documents (
  document_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES core.tenants(tenant_id) ON DELETE CASCADE,
  doc_type TEXT NOT NULL CHECK (doc_type IN ('TAX_INVOICE', 'BILL_OF_SUPPLY', 'SAAS_TAX_INVOICE')),
  financial_year TEXT NOT NULL,
  sequence_no INTEGER NOT NULL CHECK (sequence_no > 0),
  document_number TEXT NOT NULL,
  business_date TEXT NOT NULL,
  billing_month TEXT NOT NULL,
  reference_type TEXT NOT NULL CHECK (reference_type IN ('ALLOCATION', 'SAAS_SUBSCRIPTION')),
  reference_id TEXT NOT NULL,
  policy_id TEXT,
  supplier_name TEXT NOT NULL,
  supplier_gstin TEXT,
  supplier_state_code TEXT NOT NULL,
  recipient_entity_id TEXT,
  recipient_name TEXT NOT NULL,
  recipient_gstin TEXT,
  place_of_supply_state_code TEXT NOT NULL,
  supply_scope TEXT NOT NULL CHECK (supply_scope IN ('INTRA_STATE', 'INTER_STATE')),
  hsn_sac_code TEXT NOT NULL,
  gst_rate_bps INTEGER NOT NULL CHECK (gst_rate_bps >= 0),
  taxable_value_paise BIGINT NOT NULL CHECK (taxable_value_paise >= 0),
  cgst_paise BIGINT NOT NULL DEFAULT 0 CHECK (cgst_paise >= 0),
  sgst_paise BIGINT NOT NULL DEFAULT 0 CHECK (sgst_paise >= 0),
  igst_paise BIGINT NOT NULL DEFAULT 0 CHECK (igst_paise >= 0),
  total_tax_paise BIGINT NOT NULL DEFAULT 0 CHECK (total_tax_paise >= 0),
  total_invoice_paise BIGINT NOT NULL CHECK (total_invoice_paise >= 0),
  notes TEXT,
  created_by_user_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (tenant_id, document_number),
  UNIQUE (tenant_id, doc_type, financial_year, sequence_no),
  UNIQUE (tenant_id, doc_type, reference_type, reference_id)
);

ALTER TABLE ledger.gst_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE ledger.gst_documents FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation_ledger_gst_documents ON ledger.gst_documents;
CREATE POLICY tenant_isolation_ledger_gst_documents ON ledger.gst_documents
  USING (core.tenant_access_allowed(tenant_id))
  WITH CHECK (core.tenant_access_allowed(tenant_id));

GRANT SELECT, INSERT, UPDATE, DELETE ON ledger.gst_documents TO harbour_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ledger.gst_documents TO harbour_platform;

CREATE INDEX IF NOT EXISTS idx_gst_documents_tenant_month
  ON ledger.gst_documents (tenant_id, billing_month, doc_type);

CREATE INDEX IF NOT EXISTS idx_gst_documents_tenant_recipient
  ON ledger.gst_documents (tenant_id, recipient_entity_id, created_at DESC);

-- 8. GST Document Line Items
CREATE TABLE IF NOT EXISTS ledger.gst_document_lines (
  line_id TEXT PRIMARY KEY,
  document_id TEXT NOT NULL REFERENCES ledger.gst_documents(document_id) ON DELETE CASCADE,
  tenant_id TEXT NOT NULL REFERENCES core.tenants(tenant_id) ON DELETE CASCADE,
  line_no INTEGER NOT NULL CHECK (line_no > 0),
  description TEXT NOT NULL,
  hsn_sac_code TEXT NOT NULL,
  quantity_label TEXT NOT NULL,
  taxable_value_paise BIGINT NOT NULL CHECK (taxable_value_paise >= 0),
  gst_rate_bps INTEGER NOT NULL CHECK (gst_rate_bps >= 0),
  cgst_paise BIGINT NOT NULL DEFAULT 0 CHECK (cgst_paise >= 0),
  sgst_paise BIGINT NOT NULL DEFAULT 0 CHECK (sgst_paise >= 0),
  igst_paise BIGINT NOT NULL DEFAULT 0 CHECK (igst_paise >= 0),
  line_total_paise BIGINT NOT NULL CHECK (line_total_paise >= 0)
);

ALTER TABLE ledger.gst_document_lines ENABLE ROW LEVEL SECURITY;
ALTER TABLE ledger.gst_document_lines FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation_ledger_gst_document_lines ON ledger.gst_document_lines;
CREATE POLICY tenant_isolation_ledger_gst_document_lines ON ledger.gst_document_lines
  USING (core.tenant_access_allowed(tenant_id))
  WITH CHECK (core.tenant_access_allowed(tenant_id));

GRANT SELECT, INSERT, UPDATE, DELETE ON ledger.gst_document_lines TO harbour_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ledger.gst_document_lines TO harbour_platform;

CREATE INDEX IF NOT EXISTS idx_gst_document_lines_doc
  ON ledger.gst_document_lines (tenant_id, document_id, line_no);

-- 9. SaaS Billing Subscriptions (Mode A fixed monthly plan per tenant)
CREATE TABLE IF NOT EXISTS core.saas_subscriptions (
  subscription_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL UNIQUE REFERENCES core.tenants(tenant_id) ON DELETE CASCADE,
  plan_code TEXT NOT NULL DEFAULT 'MODE_A_STANDARD',
  plan_name TEXT NOT NULL DEFAULT 'HarbourOS Mode A Fixed Monthly Plan',
  commercial_mode TEXT NOT NULL DEFAULT 'FIXED_SAAS_ONLY'
    CHECK (commercial_mode IN ('FIXED_SAAS_ONLY', 'INSTITUTIONAL_TECH_SHARE', 'BUYER_SERVICE_FEE')),
  monthly_fee_paise BIGINT NOT NULL CHECK (monthly_fee_paise >= 0),
  grace_period_days INTEGER NOT NULL DEFAULT 15 CHECK (grace_period_days >= 0 AND grace_period_days <= 90),
  status TEXT NOT NULL DEFAULT 'ACTIVE'
    CHECK (status IN ('ACTIVE', 'GRACE_PERIOD', 'SUSPENDED', 'CANCELLED')),
  legal_signoff_ref TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

ALTER TABLE core.saas_subscriptions ENABLE ROW LEVEL SECURITY;
ALTER TABLE core.saas_subscriptions FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation_core_saas_subscriptions ON core.saas_subscriptions;
CREATE POLICY tenant_isolation_core_saas_subscriptions ON core.saas_subscriptions
  USING (core.tenant_access_allowed(tenant_id))
  WITH CHECK (core.tenant_access_allowed(tenant_id));

GRANT SELECT, INSERT, UPDATE, DELETE ON core.saas_subscriptions TO harbour_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON core.saas_subscriptions TO harbour_platform;

-- 10. Monthly Platform SaaS Invoices (linked to shared GST document engine)
CREATE TABLE IF NOT EXISTS ledger.saas_invoices (
  saas_invoice_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES core.tenants(tenant_id) ON DELETE CASCADE,
  subscription_id TEXT NOT NULL REFERENCES core.saas_subscriptions(subscription_id) ON DELETE CASCADE,
  gst_document_id TEXT NOT NULL REFERENCES ledger.gst_documents(document_id),
  billing_month TEXT NOT NULL,
  base_fee_paise BIGINT NOT NULL CHECK (base_fee_paise >= 0),
  gst_paise BIGINT NOT NULL CHECK (gst_paise >= 0),
  total_paise BIGINT NOT NULL CHECK (total_paise >= 0),
  due_date TEXT NOT NULL,
  grace_until_date TEXT NOT NULL,
  payment_status TEXT NOT NULL DEFAULT 'UNPAID'
    CHECK (payment_status IN ('UNPAID', 'PAID', 'OVERDUE', 'WAIVED')),
  paid_at TEXT,
  payment_ref TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (tenant_id, billing_month)
);

ALTER TABLE ledger.saas_invoices ENABLE ROW LEVEL SECURITY;
ALTER TABLE ledger.saas_invoices FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation_ledger_saas_invoices ON ledger.saas_invoices;
CREATE POLICY tenant_isolation_ledger_saas_invoices ON ledger.saas_invoices
  USING (core.tenant_access_allowed(tenant_id))
  WITH CHECK (core.tenant_access_allowed(tenant_id));

GRANT SELECT, INSERT, UPDATE, DELETE ON ledger.saas_invoices TO harbour_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ledger.saas_invoices TO harbour_platform;

CREATE INDEX IF NOT EXISTS idx_saas_invoices_tenant_month
  ON ledger.saas_invoices (tenant_id, billing_month DESC);
