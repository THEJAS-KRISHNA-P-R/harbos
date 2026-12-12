import type { GstDocType, GstSupplyScope } from '@shared/domain/gst-invoice.ts';

export interface GstDocumentRow {
  document_id: string;
  tenant_id: string;
  doc_type: GstDocType;
  financial_year: string;
  sequence_no: number;
  document_number: string;
  business_date: string;
  billing_month: string;
  reference_type: 'ALLOCATION' | 'SAAS_SUBSCRIPTION';
  reference_id: string;
  policy_id: string | null;
  supplier_name: string;
  supplier_gstin: string | null;
  supplier_state_code: string;
  recipient_entity_id: string | null;
  recipient_name: string;
  recipient_gstin: string | null;
  place_of_supply_state_code: string;
  supply_scope: GstSupplyScope;
  hsn_sac_code: string;
  gst_rate_bps: number;
  taxable_value_paise: string;
  cgst_paise: string;
  sgst_paise: string;
  igst_paise: string;
  total_tax_paise: string;
  total_invoice_paise: string;
  notes: string | null;
  created_by_user_id: string;
  created_at: string;
}

export interface GstDocumentLineRow {
  line_id: string;
  document_id: string;
  tenant_id: string;
  line_no: number;
  description: string;
  hsn_sac_code: string;
  quantity_label: string;
  taxable_value_paise: string;
  gst_rate_bps: number;
  cgst_paise: string;
  sgst_paise: string;
  igst_paise: string;
  line_total_paise: string;
}

export interface SaasSubscriptionRow {
  subscription_id: string;
  tenant_id: string;
  tenant_name_en?: string;
  tenant_status?: string;
  tenant_short_code?: string;
  tenant_gstin?: string | null;
  tenant_state_code?: string;
  tenant_legal_name?: string | null;
  plan_code: string;
  plan_name: string;
  commercial_mode: 'FIXED_SAAS_ONLY' | 'INSTITUTIONAL_TECH_SHARE' | 'BUYER_SERVICE_FEE';
  monthly_fee_paise: string;
  grace_period_days: number;
  status: 'ACTIVE' | 'GRACE_PERIOD' | 'SUSPENDED' | 'CANCELLED';
  legal_signoff_ref: string | null;
  created_at: string;
  updated_at: string;
}

export interface SaasInvoiceRow {
  saas_invoice_id: string;
  tenant_id: string;
  tenant_name_en?: string;
  subscription_id: string;
  gst_document_id: string;
  document_number?: string;
  billing_month: string;
  base_fee_paise: string;
  gst_paise: string;
  total_paise: string;
  due_date: string;
  grace_until_date: string;
  payment_status: 'UNPAID' | 'PAID' | 'OVERDUE' | 'WAIVED';
  paid_at: string | null;
  payment_ref: string | null;
  created_at: string;
  updated_at: string;
}

export interface AllocationBillingContextRow {
  allocation_id: string;
  tenant_id: string;
  lot_id: string;
  lot_code: string;
  species_code: string;
  species_name_en: string;
  buyer_id: string;
  buyer_name: string;
  buyer_gstin: string | null;
  buyer_state_code: string;
  boxes_allocated: number;
  gross_amount_paise: string;
  buyer_fee_paise: string;
  gst_paise: string;
  allocated_at: string;
  tenant_name_en: string;
  tenant_short_code: string;
  tenant_timezone: string;
  tenant_gstin: string | null;
  tenant_state_code: string;
  tenant_legal_name: string | null;
  tenant_registered_address: string | null;
  policy_id: string | null;
  buyer_fee_gst_bps: number;
  buyer_fee_sac_code: string;
  fish_hsn_code: string;
}
