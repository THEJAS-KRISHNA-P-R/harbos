import crypto from 'node:crypto';
import type { DbPort } from '@server/ports/db.ts';
import type { GstDocType } from '@shared/domain/gst-invoice.ts';
import type {
  AllocationBillingContextRow,
  GstDocumentLineRow,
  GstDocumentRow,
  SaasInvoiceRow,
  SaasSubscriptionRow,
} from './types.ts';

export type {
  AllocationBillingContextRow,
  GstDocumentLineRow,
  GstDocumentRow,
  SaasInvoiceRow,
  SaasSubscriptionRow,
};

/**
 * Concurrency-safe, gap-free FY invoice sequence allocation using `FOR UPDATE`.
 */
export async function nextInvoiceSequenceInTx(
  tx: DbPort,
  params: {
    tenantId: string;
    docType: GstDocType;
    financialYear: string;
    prefix: string;
    nowIso: string;
  }
): Promise<number> {
  const sequenceId = `SEQ-${crypto.randomUUID().slice(0, 12).toUpperCase()}`;
  await tx.query(
    `INSERT INTO ledger.invoice_sequences (
       sequence_id, tenant_id, doc_type, financial_year, prefix, last_seq, updated_at
     ) VALUES ($1, $2, $3, $4, $5, 0, $6)
     ON CONFLICT (tenant_id, doc_type, financial_year) DO NOTHING`,
    [
      sequenceId,
      params.tenantId,
      params.docType,
      params.financialYear,
      params.prefix,
      params.nowIso,
    ]
  );

  const lockRes = await tx.query<{ last_seq: number }>(
    `SELECT last_seq
     FROM ledger.invoice_sequences
     WHERE tenant_id = $1 AND doc_type = $2 AND financial_year = $3
     FOR UPDATE`,
    [params.tenantId, params.docType, params.financialYear]
  );

  const nextSeq = Number(lockRes.rows[0]?.last_seq ?? 0) + 1;

  await tx.query(
    `UPDATE ledger.invoice_sequences
     SET last_seq = $1, prefix = $2, updated_at = $3
     WHERE tenant_id = $4 AND doc_type = $5 AND financial_year = $6`,
    [
      nextSeq,
      params.prefix,
      params.nowIso,
      params.tenantId,
      params.docType,
      params.financialYear,
    ]
  );

  return nextSeq;
}

export async function findExistingGstDocumentByRefInTx(
  tx: DbPort,
  params: {
    tenantId: string;
    docType: GstDocType;
    referenceType: 'ALLOCATION' | 'SAAS_SUBSCRIPTION';
    referenceId: string;
  }
): Promise<GstDocumentRow | null> {
  const res = await tx.query<GstDocumentRow>(
    `SELECT * FROM ledger.gst_documents
     WHERE tenant_id = $1 AND doc_type = $2 AND reference_type = $3 AND reference_id = $4
     LIMIT 1`,
    [params.tenantId, params.docType, params.referenceType, params.referenceId]
  );
  return res.rows[0] ?? null;
}

export async function insertGstDocumentWithLinesInTx(
  tx: DbPort,
  doc: Omit<GstDocumentRow, 'created_at'> & { created_at: string },
  lines: ReadonlyArray<GstDocumentLineRow>
): Promise<GstDocumentRow> {
  const res = await tx.query<GstDocumentRow>(
    `INSERT INTO ledger.gst_documents (
       document_id, tenant_id, doc_type, financial_year, sequence_no, document_number,
       business_date, billing_month, reference_type, reference_id, policy_id,
       supplier_name, supplier_gstin, supplier_state_code,
       recipient_entity_id, recipient_name, recipient_gstin,
       place_of_supply_state_code, supply_scope, hsn_sac_code, gst_rate_bps,
       taxable_value_paise, cgst_paise, sgst_paise, igst_paise,
       total_tax_paise, total_invoice_paise, notes, created_by_user_id, created_at
     ) VALUES (
       $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29,$30
     )
     RETURNING *`,
    [
      doc.document_id,
      doc.tenant_id,
      doc.doc_type,
      doc.financial_year,
      doc.sequence_no,
      doc.document_number,
      doc.business_date,
      doc.billing_month,
      doc.reference_type,
      doc.reference_id,
      doc.policy_id,
      doc.supplier_name,
      doc.supplier_gstin,
      doc.supplier_state_code,
      doc.recipient_entity_id,
      doc.recipient_name,
      doc.recipient_gstin,
      doc.place_of_supply_state_code,
      doc.supply_scope,
      doc.hsn_sac_code,
      doc.gst_rate_bps,
      doc.taxable_value_paise,
      doc.cgst_paise,
      doc.sgst_paise,
      doc.igst_paise,
      doc.total_tax_paise,
      doc.total_invoice_paise,
      doc.notes,
      doc.created_by_user_id,
      doc.created_at,
    ]
  );

  for (const line of lines) {
    await tx.query(
      `INSERT INTO ledger.gst_document_lines (
         line_id, document_id, tenant_id, line_no, description, hsn_sac_code,
         quantity_label, taxable_value_paise, gst_rate_bps,
         cgst_paise, sgst_paise, igst_paise, line_total_paise
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
      [
        line.line_id,
        line.document_id,
        line.tenant_id,
        line.line_no,
        line.description,
        line.hsn_sac_code,
        line.quantity_label,
        line.taxable_value_paise,
        line.gst_rate_bps,
        line.cgst_paise,
        line.sgst_paise,
        line.igst_paise,
        line.line_total_paise,
      ]
    );
  }

  return res.rows[0]!;
}

export async function fetchAllocationBillingContextInTx(
  tx: DbPort,
  tenantId: string,
  allocationId: string
): Promise<AllocationBillingContextRow | null> {
  const res = await tx.query<AllocationBillingContextRow>(
    `SELECT a.allocation_id, a.tenant_id, a.lot_id, l.lot_code,
            COALESCE(sc.code, l.species_id) AS species_code,
            COALESCE(sc.name_en, l.species_id) AS species_name_en,
            a.buyer_id, b.buyer_name, b.gstin AS buyer_gstin,
            COALESCE(b.state_code, '32') AS buyer_state_code,
            a.boxes_allocated,
            a.hammer_paise::text AS gross_amount_paise,
            GREATEST(0, a.buyer_payable_paise - a.hammer_paise - a.gst_paise)::text AS buyer_fee_paise,
            a.gst_paise::text AS gst_paise,
            a.created_at::text AS allocated_at,
            t.name_en AS tenant_name_en,
            t.short_code AS tenant_short_code,
            COALESCE(t.timezone, 'Asia/Kolkata') AS tenant_timezone,
            t.gstin AS tenant_gstin,
            COALESCE(t.state_code, '32') AS tenant_state_code,
            t.legal_name AS tenant_legal_name,
            t.registered_address AS tenant_registered_address,
            p.policy_id,
            COALESCE(p.gst_rate_bps, 1800) AS buyer_fee_gst_bps,
            COALESCE(p.buyer_fee_sac_code, '996211') AS buyer_fee_sac_code,
            COALESCE(p.fish_hsn_code, '0302') AS fish_hsn_code
     FROM auction.sale_allocations a
     JOIN auction.lots l ON l.lot_id = a.lot_id AND l.tenant_id = a.tenant_id
     LEFT JOIN harbour.species sc
       ON sc.species_id = l.species_id AND sc.tenant_id = l.tenant_id
     JOIN harbour.buyers b ON b.buyer_id = a.buyer_id AND b.tenant_id = a.tenant_id
     JOIN core.tenants t ON t.tenant_id = a.tenant_id
     LEFT JOIN core.commission_policies p
       ON p.policy_id = COALESCE(a.policy_id, t.active_policy_id) AND p.tenant_id = a.tenant_id
     WHERE a.tenant_id = $1 AND a.allocation_id = $2
     LIMIT 1`,
    [tenantId, allocationId]
  );
  return res.rows[0] ?? null;
}

export async function listGstDocumentsInTx(
  db: DbPort,
  params: {
    tenantId: string;
    docType?: GstDocType | undefined;
    billingMonth?: string | undefined;
    recipientEntityId?: string | undefined;
    limit: number;
  }
): Promise<ReadonlyArray<GstDocumentRow>> {
  const conds = ['tenant_id = $1'];
  const vals: unknown[] = [params.tenantId];

  if (params.docType) {
    vals.push(params.docType);
    conds.push(`doc_type = $${vals.length}`);
  }
  if (params.billingMonth) {
    vals.push(params.billingMonth);
    conds.push(`billing_month = $${vals.length}`);
  }
  if (params.recipientEntityId) {
    vals.push(params.recipientEntityId);
    conds.push(`recipient_entity_id = $${vals.length}`);
  }

  vals.push(params.limit);

  const res = await db.query<GstDocumentRow>(
    `SELECT * FROM ledger.gst_documents
     WHERE ${conds.join(' AND ')}
     ORDER BY created_at DESC, sequence_no DESC
     LIMIT $${vals.length}`,
    vals
  );
  return res.rows;
}

export async function fetchGstDocumentWithLinesInTx(
  db: DbPort,
  tenantId: string,
  documentId: string
): Promise<{
  doc: GstDocumentRow;
  lines: ReadonlyArray<GstDocumentLineRow>;
  supplierAddress: string | null;
} | null> {
  const docRes = await db.query<
    GstDocumentRow & { tenant_registered_address: string | null }
  >(
    `SELECT d.*, t.registered_address AS tenant_registered_address
     FROM ledger.gst_documents d
     LEFT JOIN core.tenants t ON t.tenant_id = d.tenant_id
     WHERE d.tenant_id = $1 AND d.document_id = $2
     LIMIT 1`,
    [tenantId, documentId]
  );
  const row = docRes.rows[0];
  if (!row) return null;

  const linesRes = await db.query<GstDocumentLineRow>(
    `SELECT * FROM ledger.gst_document_lines
     WHERE tenant_id = $1 AND document_id = $2
     ORDER BY line_no ASC`,
    [tenantId, documentId]
  );

  const { tenant_registered_address, ...doc } = row;
  return {
    doc,
    lines: linesRes.rows,
    supplierAddress: tenant_registered_address ?? null,
  };
}

export async function findGstDocumentTenantByIdInTx(
  tx: DbPort,
  documentId: string
): Promise<string | null> {
  const res = await tx.query<{ tenant_id: string }>(
    `SELECT tenant_id FROM ledger.gst_documents WHERE document_id = $1 LIMIT 1`,
    [documentId]
  );
  return res.rows[0]?.tenant_id ?? null;
}

export async function listSaasSubscriptionsInTx(
  tx: DbPort,
  tenantId?: string | undefined
): Promise<ReadonlyArray<SaasSubscriptionRow>> {
  if (tenantId) {
    const res = await tx.query<SaasSubscriptionRow>(
      `SELECT s.*, t.name_en AS tenant_name_en, COALESCE(t.status, 'ACTIVE') AS tenant_status,
              t.short_code AS tenant_short_code, t.gstin AS tenant_gstin,
              COALESCE(t.state_code, '32') AS tenant_state_code,
              t.legal_name AS tenant_legal_name
       FROM core.saas_subscriptions s
       JOIN core.tenants t ON t.tenant_id = s.tenant_id
       WHERE s.tenant_id = $1
       ORDER BY s.created_at ASC`,
      [tenantId]
    );
    return res.rows;
  }
  const res = await tx.query<SaasSubscriptionRow>(
    `SELECT s.*, t.name_en AS tenant_name_en, COALESCE(t.status, 'ACTIVE') AS tenant_status,
            t.short_code AS tenant_short_code, t.gstin AS tenant_gstin,
            COALESCE(t.state_code, '32') AS tenant_state_code,
            t.legal_name AS tenant_legal_name
     FROM core.saas_subscriptions s
     JOIN core.tenants t ON t.tenant_id = s.tenant_id
     ORDER BY t.name_en ASC`
  );
  return res.rows;
}

export async function fetchTenantActivePolicyForSaasInTx(
  tx: DbPort,
  tenantId: string
) {
  const res = await tx.query<{
    policy_id: string;
    commercial_mode: string;
    legal_signoff_ref: string | null;
    legal_signoff_date: string | null;
    saas_sac_code: string;
    saas_gst_rate_bps: number;
  }>(
    `SELECT p.policy_id, p.commercial_mode, p.legal_signoff_ref, p.legal_signoff_date,
            COALESCE(p.saas_sac_code, '998314') AS saas_sac_code,
            COALESCE(p.saas_gst_rate_bps, p.gst_rate_bps, 1800) AS saas_gst_rate_bps
     FROM core.tenants t
     JOIN core.commission_policies p
       ON p.policy_id = t.active_policy_id AND p.tenant_id = t.tenant_id
     WHERE t.tenant_id = $1
     LIMIT 1`,
    [tenantId]
  );
  return res.rows[0] ?? null;
}

export async function upsertSaasSubscriptionInTx(
  tx: DbPort,
  params: {
    subscriptionId: string;
    tenantId: string;
    planCode: string;
    planName: string;
    commercialMode: 'FIXED_SAAS_ONLY' | 'INSTITUTIONAL_TECH_SHARE' | 'BUYER_SERVICE_FEE';
    monthlyFeePaise: string;
    gracePeriodDays: number;
    legalSignoffRef: string | null;
    nowIso: string;
  }
): Promise<SaasSubscriptionRow> {
  const res = await tx.query<SaasSubscriptionRow>(
    `INSERT INTO core.saas_subscriptions (
       subscription_id, tenant_id, plan_code, plan_name, commercial_mode,
       monthly_fee_paise, grace_period_days, status, legal_signoff_ref,
       created_at, updated_at
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,'ACTIVE',$8,$9,$9)
     ON CONFLICT (tenant_id) DO UPDATE
       SET plan_code = EXCLUDED.plan_code,
           plan_name = EXCLUDED.plan_name,
           commercial_mode = EXCLUDED.commercial_mode,
           monthly_fee_paise = EXCLUDED.monthly_fee_paise,
           grace_period_days = EXCLUDED.grace_period_days,
           legal_signoff_ref = EXCLUDED.legal_signoff_ref,
           updated_at = EXCLUDED.updated_at
     RETURNING *`,
    [
      params.subscriptionId,
      params.tenantId,
      params.planCode,
      params.planName,
      params.commercialMode,
      params.monthlyFeePaise,
      params.gracePeriodDays,
      params.legalSignoffRef,
      params.nowIso,
    ]
  );
  return res.rows[0]!;
}

export async function listSaasInvoicesInTx(
  tx: DbPort,
  params: { tenantId?: string | undefined; billingMonth?: string | undefined }
): Promise<ReadonlyArray<SaasInvoiceRow>> {
  const conds: string[] = [];
  const vals: unknown[] = [];
  if (params.tenantId) {
    vals.push(params.tenantId);
    conds.push(`si.tenant_id = $${vals.length}`);
  }
  if (params.billingMonth) {
    vals.push(params.billingMonth);
    conds.push(`si.billing_month = $${vals.length}`);
  }
  const whereSql = conds.length > 0 ? `WHERE ${conds.join(' AND ')}` : '';
  const res = await tx.query<SaasInvoiceRow>(
    `SELECT si.*, t.name_en AS tenant_name_en, gd.document_number
     FROM ledger.saas_invoices si
     JOIN core.tenants t ON t.tenant_id = si.tenant_id
     JOIN ledger.gst_documents gd ON gd.document_id = si.gst_document_id
     ${whereSql}
     ORDER BY si.billing_month DESC, si.created_at DESC`,
    vals
  );
  return res.rows;
}

export async function findSaasInvoiceByTenantMonthInTx(
  tx: DbPort,
  tenantId: string,
  billingMonth: string
): Promise<SaasInvoiceRow | null> {
  const res = await tx.query<SaasInvoiceRow>(
    `SELECT si.*, gd.document_number
     FROM ledger.saas_invoices si
     JOIN ledger.gst_documents gd ON gd.document_id = si.gst_document_id
     WHERE si.tenant_id = $1 AND si.billing_month = $2
     LIMIT 1`,
    [tenantId, billingMonth]
  );
  return res.rows[0] ?? null;
}

export async function insertSaasInvoiceInTx(
  tx: DbPort,
  params: {
    saasInvoiceId: string;
    tenantId: string;
    subscriptionId: string;
    gstDocumentId: string;
    billingMonth: string;
    baseFeePaise: string;
    gstPaise: string;
    totalPaise: string;
    dueDate: string;
    graceUntilDate: string;
    nowIso: string;
  }
): Promise<SaasInvoiceRow> {
  const res = await tx.query<SaasInvoiceRow>(
    `INSERT INTO ledger.saas_invoices (
       saas_invoice_id, tenant_id, subscription_id, gst_document_id,
       billing_month, base_fee_paise, gst_paise, total_paise,
       due_date, grace_until_date, payment_status, created_at, updated_at
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'UNPAID',$11,$11)
     RETURNING *`,
    [
      params.saasInvoiceId,
      params.tenantId,
      params.subscriptionId,
      params.gstDocumentId,
      params.billingMonth,
      params.baseFeePaise,
      params.gstPaise,
      params.totalPaise,
      params.dueDate,
      params.graceUntilDate,
      params.nowIso,
    ]
  );
  return res.rows[0]!;
}

export async function markSaasInvoicePaidInTx(
  tx: DbPort,
  params: {
    saasInvoiceId: string;
    paymentRef: string;
    nowIso: string;
  }
): Promise<SaasInvoiceRow | null> {
  const lockRes = await tx.query<SaasInvoiceRow>(
    `SELECT * FROM ledger.saas_invoices WHERE saas_invoice_id = $1 FOR UPDATE`,
    [params.saasInvoiceId]
  );
  const existing = lockRes.rows[0];
  if (!existing) return null;
  if (existing.payment_status === 'PAID') return existing;

  const updRes = await tx.query<SaasInvoiceRow>(
    `UPDATE ledger.saas_invoices
     SET payment_status = 'PAID', paid_at = $1, payment_ref = $2, updated_at = $1
     WHERE saas_invoice_id = $3
     RETURNING *`,
    [params.nowIso, params.paymentRef, params.saasInvoiceId]
  );

  // If no other unpaid/overdue invoices remain past grace, restore subscription & suspended tenant.
  const openOverdueRes = await tx.query<{ cnt: number }>(
    `SELECT COUNT(*)::int AS cnt
     FROM ledger.saas_invoices
     WHERE tenant_id = $1 AND payment_status IN ('UNPAID', 'OVERDUE')`,
    [existing.tenant_id]
  );
  if ((openOverdueRes.rows[0]?.cnt ?? 0) === 0) {
    await tx.query(
      `UPDATE core.saas_subscriptions
       SET status = 'ACTIVE', updated_at = $1
       WHERE tenant_id = $2 AND status IN ('GRACE_PERIOD', 'SUSPENDED')`,
      [params.nowIso, existing.tenant_id]
    );
    await tx.query(
      `UPDATE core.tenants
       SET status = 'ACTIVE', suspended_at = NULL, suspension_reason = NULL
       WHERE tenant_id = $1 AND status = 'SUSPENDED'`,
      [existing.tenant_id]
    );
  }

  return updRes.rows[0]!;
}

export async function listUnpaidSaasInvoicesForGraceInTx(
  tx: DbPort,
  tenantId?: string | undefined
): Promise<ReadonlyArray<SaasInvoiceRow & { tenant_status: string }>> {
  if (tenantId) {
    const res = await tx.query<SaasInvoiceRow & { tenant_status: string }>(
      `SELECT si.*, COALESCE(t.status, 'ACTIVE') AS tenant_status
       FROM ledger.saas_invoices si
       JOIN core.tenants t ON t.tenant_id = si.tenant_id
       WHERE si.tenant_id = $1 AND si.payment_status IN ('UNPAID', 'OVERDUE')`,
      [tenantId]
    );
    return res.rows;
  }
  const res = await tx.query<SaasInvoiceRow & { tenant_status: string }>(
    `SELECT si.*, COALESCE(t.status, 'ACTIVE') AS tenant_status
     FROM ledger.saas_invoices si
     JOIN core.tenants t ON t.tenant_id = si.tenant_id
     WHERE si.payment_status IN ('UNPAID', 'OVERDUE')`
  );
  return res.rows;
}

export async function applySaasGraceOutcomeInTx(
  tx: DbPort,
  params: {
    saasInvoiceId: string;
    tenantId: string;
    outcome: 'GRACE_PERIOD' | 'SUSPEND';
    reason: string;
    nowIso: string;
  }
): Promise<void> {
  await tx.query(
    `UPDATE ledger.saas_invoices
     SET payment_status = 'OVERDUE', updated_at = $1
     WHERE saas_invoice_id = $2`,
    [params.nowIso, params.saasInvoiceId]
  );

  if (params.outcome === 'GRACE_PERIOD') {
    await tx.query(
      `UPDATE core.saas_subscriptions
       SET status = 'GRACE_PERIOD', updated_at = $1
       WHERE tenant_id = $2 AND status = 'ACTIVE'`,
      [params.nowIso, params.tenantId]
    );
    return;
  }

  await tx.query(
    `UPDATE core.saas_subscriptions
     SET status = 'SUSPENDED', updated_at = $1
     WHERE tenant_id = $2`,
    [params.nowIso, params.tenantId]
  );
  await tx.query(
    `UPDATE core.tenants
     SET status = 'SUSPENDED', suspended_at = $1, suspension_reason = $2
     WHERE tenant_id = $3 AND status <> 'OFFBOARDED'`,
    [params.nowIso, params.reason, params.tenantId]
  );
}
