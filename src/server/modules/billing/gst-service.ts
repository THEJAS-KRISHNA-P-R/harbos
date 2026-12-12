import crypto from 'node:crypto';
import { auditInTx, withPlatform, type DbPort } from '@server/ports/db.ts';
import { AppError } from '@server/platform/errors.ts';
import type { AuthSessionClaims } from '@server/platform/auth.ts';
import { businessDate } from '@shared/domain/business-date.ts';
import {
  computeGstTaxSplit,
  extractStateCodeFromGstin,
  formatGstDocumentNumber,
  formatGstDocumentPrefix,
  formatGstr1Csv,
  indianFinancialYear,
  type GstDocType,
} from '@shared/domain/gst-invoice.ts';
import { buildGstDocumentPdfBytes } from '@shared/domain/gst-pdf.ts';
import {
  fetchAllocationBillingContextInTx,
  fetchGstDocumentWithLinesInTx,
  findExistingGstDocumentByRefInTx,
  findGstDocumentTenantByIdInTx,
  insertGstDocumentWithLinesInTx,
  listGstDocumentsInTx,
  nextInvoiceSequenceInTx,
  type GstDocumentLineRow,
  type GstDocumentRow,
} from './repo.ts';

export interface IssueGstDocumentInTxInput {
  readonly tenantId: string;
  readonly shortCode: string;
  readonly docType: GstDocType;
  readonly businessDateStr: string;
  readonly billingMonth?: string | undefined;
  readonly referenceType: 'ALLOCATION' | 'SAAS_SUBSCRIPTION';
  readonly referenceId: string;
  readonly policyId: string | null;
  readonly supplierName: string;
  readonly supplierGstin: string | null;
  readonly supplierStateCode: string;
  readonly recipientEntityId: string | null;
  readonly recipientName: string;
  readonly recipientGstin: string | null;
  readonly placeOfSupplyStateCode: string;
  readonly hsnSacCode: string;
  readonly gstRateBps: number;
  readonly taxableValuePaise: bigint;
  readonly lineDescription: string;
  readonly quantityLabel: string;
  readonly notes?: string | null | undefined;
  readonly actorUserId: string;
  readonly actorRole: AuthSessionClaims['role'];
}

/**
 * Shared atomic GST document engine used by Harbour Allocation billing
 * (`TAX_INVOICE` + `BILL_OF_SUPPLY`) and Platform Mode A SaaS billing (`SAAS_TAX_INVOICE`).
 * Idempotent by `(tenant_id, doc_type, reference_type, reference_id)` so retries never create gaps.
 */
export async function issueGstDocumentInTx(
  tx: DbPort,
  input: IssueGstDocumentInTxInput
): Promise<{ document: GstDocumentRow; created: boolean }> {
  const existing = await findExistingGstDocumentByRefInTx(tx, {
    tenantId: input.tenantId,
    docType: input.docType,
    referenceType: input.referenceType,
    referenceId: input.referenceId,
  });
  if (existing) {
    return { document: existing, created: false };
  }

  const nowIso = new Date().toISOString();
  const financialYear = indianFinancialYear(input.businessDateStr);
  const billingMonth = input.billingMonth ?? input.businessDateStr.slice(0, 7);
  const prefix = formatGstDocumentPrefix(
    input.shortCode,
    input.docType,
    financialYear
  );

  const sequenceNo = await nextInvoiceSequenceInTx(tx, {
    tenantId: input.tenantId,
    docType: input.docType,
    financialYear,
    prefix,
    nowIso,
  });

  const documentNumber = formatGstDocumentNumber({
    shortCode: input.shortCode,
    docType: input.docType,
    financialYear,
    sequenceNo,
  });

  const split = computeGstTaxSplit({
    taxableValuePaise: input.taxableValuePaise,
    gstRateBps: input.gstRateBps,
    supplierStateCode: input.supplierStateCode,
    placeOfSupplyStateCode: input.placeOfSupplyStateCode,
  });

  const documentId = `GST-${crypto.randomUUID().slice(0, 12).toUpperCase()}`;
  const lineId = `GSTL-${crypto.randomUUID().slice(0, 12).toUpperCase()}`;

  const line: GstDocumentLineRow = {
    line_id: lineId,
    document_id: documentId,
    tenant_id: input.tenantId,
    line_no: 1,
    description: input.lineDescription,
    hsn_sac_code: input.hsnSacCode,
    quantity_label: input.quantityLabel,
    taxable_value_paise: split.taxableValuePaise.toString(),
    gst_rate_bps: split.gstRateBps,
    cgst_paise: split.cgstPaise.toString(),
    sgst_paise: split.sgstPaise.toString(),
    igst_paise: split.igstPaise.toString(),
    line_total_paise: split.totalInvoicePaise.toString(),
  };

  const doc = await insertGstDocumentWithLinesInTx(
    tx,
    {
      document_id: documentId,
      tenant_id: input.tenantId,
      doc_type: input.docType,
      financial_year: financialYear,
      sequence_no: sequenceNo,
      document_number: documentNumber,
      business_date: input.businessDateStr,
      billing_month: billingMonth,
      reference_type: input.referenceType,
      reference_id: input.referenceId,
      policy_id: input.policyId,
      supplier_name: input.supplierName,
      supplier_gstin: input.supplierGstin,
      supplier_state_code: input.supplierStateCode,
      recipient_entity_id: input.recipientEntityId,
      recipient_name: input.recipientName,
      recipient_gstin: input.recipientGstin,
      place_of_supply_state_code: input.placeOfSupplyStateCode,
      supply_scope: split.supplyScope,
      hsn_sac_code: input.hsnSacCode,
      gst_rate_bps: split.gstRateBps,
      taxable_value_paise: split.taxableValuePaise.toString(),
      cgst_paise: split.cgstPaise.toString(),
      sgst_paise: split.sgstPaise.toString(),
      igst_paise: split.igstPaise.toString(),
      total_tax_paise: split.totalTaxPaise.toString(),
      total_invoice_paise: split.totalInvoicePaise.toString(),
      notes: input.notes ?? null,
      created_by_user_id: input.actorUserId,
      created_at: nowIso,
    },
    [line]
  );

  await auditInTx(tx, {
    tenantId: input.tenantId,
    actorUserId: input.actorUserId,
    actorRole: input.actorRole,
    actionCode: 'GST_DOCUMENT_ISSUED',
    targetType: 'GST_DOCUMENT',
    targetId: doc.document_id,
    details: {
      docType: doc.doc_type,
      documentNumber: doc.document_number,
      financialYear: doc.financial_year,
      sequenceNo: doc.sequence_no,
      supplyScope: doc.supply_scope,
      taxableValuePaise: doc.taxable_value_paise,
      totalTaxPaise: doc.total_tax_paise,
      totalInvoicePaise: doc.total_invoice_paise,
      referenceType: doc.reference_type,
      referenceId: doc.reference_id,
    },
  });

  return { document: doc, created: true };
}

export async function generateGstDocumentsForAllocation(
  db: DbPort,
  claims: AuthSessionClaims,
  allocationId: string
) {
  return db.transaction(async (tx) => {
    const ctx = await fetchAllocationBillingContextInTx(
      tx,
      claims.tenantId,
      allocationId
    );
    if (!ctx) {
      throw new AppError(
        'NOT_FOUND',
        `Allocation ${allocationId} not found in this harbour`,
        404
      );
    }

    const allocatedDate = new Date(ctx.allocated_at);
    const bizDate = Number.isNaN(allocatedDate.getTime())
      ? businessDate(new Date(), ctx.tenant_timezone)
      : businessDate(allocatedDate, ctx.tenant_timezone);

    const supplierStateCode = extractStateCodeFromGstin(
      ctx.tenant_gstin,
      ctx.tenant_state_code
    );
    const placeOfSupplyStateCode = extractStateCodeFromGstin(
      ctx.buyer_gstin,
      ctx.buyer_state_code
    );
    const supplierName = ctx.tenant_legal_name || ctx.tenant_name_en;

    // 1. Fresh fish sale always gets an exempt Bill of Supply (HSN 0302, 0% GST)
    const bosResult = await issueGstDocumentInTx(tx, {
      tenantId: ctx.tenant_id,
      shortCode: ctx.tenant_short_code,
      docType: 'BILL_OF_SUPPLY',
      businessDateStr: bizDate,
      referenceType: 'ALLOCATION',
      referenceId: ctx.allocation_id,
      policyId: ctx.policy_id,
      supplierName,
      supplierGstin: ctx.tenant_gstin,
      supplierStateCode,
      recipientEntityId: ctx.buyer_id,
      recipientName: ctx.buyer_name,
      recipientGstin: ctx.buyer_gstin,
      placeOfSupplyStateCode,
      hsnSacCode: ctx.fish_hsn_code,
      gstRateBps: 0,
      taxableValuePaise: BigInt(ctx.gross_amount_paise),
      lineDescription: `Fresh fish lot ${ctx.lot_code} - ${ctx.species_name_en}`,
      quantityLabel: `${ctx.boxes_allocated} box`,
      notes: `Allocation ${ctx.allocation_id} (Act 16 of 2021 fresh marine catch)`,
      actorUserId: claims.sub,
      actorRole: claims.role,
    });

    // 2. Buyer service fee + GST gets a Tax Invoice (SAC 996211 / policy rate) when fee > 0
    const buyerFeePaise = BigInt(ctx.buyer_fee_paise);
    let taxInvoice: GstDocumentRow | null = null;
    if (buyerFeePaise > 0n) {
      const tiResult = await issueGstDocumentInTx(tx, {
        tenantId: ctx.tenant_id,
        shortCode: ctx.tenant_short_code,
        docType: 'TAX_INVOICE',
        businessDateStr: bizDate,
        referenceType: 'ALLOCATION',
        referenceId: ctx.allocation_id,
        policyId: ctx.policy_id,
        supplierName,
        supplierGstin: ctx.tenant_gstin,
        supplierStateCode,
        recipientEntityId: ctx.buyer_id,
        recipientName: ctx.buyer_name,
        recipientGstin: ctx.buyer_gstin,
        placeOfSupplyStateCode,
        hsnSacCode: ctx.buyer_fee_sac_code,
        gstRateBps: ctx.buyer_fee_gst_bps,
        taxableValuePaise: buyerFeePaise,
        lineDescription: `Harbour buyer auction service fee (Lot ${ctx.lot_code})`,
        quantityLabel: `${ctx.boxes_allocated} box`,
        notes: `Buyer service fee for allocation ${ctx.allocation_id}`,
        actorUserId: claims.sub,
        actorRole: claims.role,
      });
      taxInvoice = tiResult.document;
    }

    return {
      allocationId: ctx.allocation_id,
      billOfSupply: bosResult.document,
      taxInvoice,
      documents: taxInvoice
        ? [bosResult.document, taxInvoice]
        : [bosResult.document],
    };
  });
}

export async function listGstDocuments(
  db: DbPort,
  claims: AuthSessionClaims,
  query: {
    docType?: GstDocType | undefined;
    billingMonth?: string | undefined;
    limit?: number | undefined;
  }
) {
  const recipientEntityId =
    claims.role === 'WHOLESALE_BUYER'
      ? (claims.entityRefId ?? '__NO_ENTITY__')
      : undefined;

  const documents = await listGstDocumentsInTx(db, {
    tenantId: claims.tenantId,
    docType: query.docType,
    billingMonth: query.billingMonth,
    recipientEntityId,
    limit: query.limit ?? 100,
  });

  return { documents, total: documents.length };
}

export async function getGstDocumentPdf(
  db: DbPort,
  platformDb: DbPort,
  claims: AuthSessionClaims,
  documentId: string
): Promise<{
  documentNumber: string;
  docType: GstDocType;
  pdfBuffer: Buffer;
}> {
  let found = await fetchGstDocumentWithLinesInTx(db, claims.tenantId, documentId);

  // SUPER_ADMIN may download SaaS PDFs issued for any managed tenant
  if (!found && claims.role === 'SUPER_ADMIN') {
    found = await withPlatform(
      platformDb,
      async (tx) => {
        const ownerTenantId = await findGstDocumentTenantByIdInTx(tx, documentId);
        if (!ownerTenantId) return null;
        return fetchGstDocumentWithLinesInTx(tx, ownerTenantId, documentId);
      },
      { readOnly: true }
    );
  }

  if (!found) {
    throw new AppError(
      'GST_DOCUMENT_NOT_FOUND',
      `GST document ${documentId} not found`,
      404
    );
  }

  if (
    claims.role === 'WHOLESALE_BUYER' &&
    found.doc.recipient_entity_id !== claims.entityRefId
  ) {
    throw new AppError(
      'FORBIDDEN',
      'Buyers can only download GST documents issued to their own buyer account.',
      403
    );
  }

  const pdfBytes = buildGstDocumentPdfBytes({
    docType: found.doc.doc_type,
    documentNumber: found.doc.document_number,
    financialYear: found.doc.financial_year,
    businessDate: found.doc.business_date,
    supplierName: found.doc.supplier_name,
    supplierGstin: found.doc.supplier_gstin,
    supplierStateCode: found.doc.supplier_state_code,
    supplierAddress: found.supplierAddress,
    recipientName: found.doc.recipient_name,
    recipientGstin: found.doc.recipient_gstin,
    placeOfSupplyStateCode: found.doc.place_of_supply_state_code,
    supplyScope: found.doc.supply_scope,
    taxableValuePaise: found.doc.taxable_value_paise,
    cgstPaise: found.doc.cgst_paise,
    sgstPaise: found.doc.sgst_paise,
    igstPaise: found.doc.igst_paise,
    totalTaxPaise: found.doc.total_tax_paise,
    totalInvoicePaise: found.doc.total_invoice_paise,
    notes: found.doc.notes,
    lines: found.lines.map((l) => ({
      lineNo: l.line_no,
      description: l.description,
      hsnSacCode: l.hsn_sac_code,
      quantityLabel: l.quantity_label,
      taxableValuePaise: l.taxable_value_paise,
      gstRateBps: l.gst_rate_bps,
      cgstPaise: l.cgst_paise,
      sgstPaise: l.sgst_paise,
      igstPaise: l.igst_paise,
      lineTotalPaise: l.line_total_paise,
    })),
  });

  return {
    documentNumber: found.doc.document_number,
    docType: found.doc.doc_type,
    pdfBuffer: Buffer.from(pdfBytes),
  };
}

export async function exportMonthlyGstr1(
  db: DbPort,
  claims: AuthSessionClaims,
  billingMonth: string
) {
  const docs = await listGstDocumentsInTx(db, {
    tenantId: claims.tenantId,
    billingMonth,
    limit: 5000,
  });

  // Sort ascending by doc_type then sequence_no for GSTR-1 return continuity
  const sorted = [...docs].sort((a, b) => {
    if (a.doc_type !== b.doc_type) return a.doc_type.localeCompare(b.doc_type);
    return a.sequence_no - b.sequence_no;
  });

  let totalTaxablePaise = 0n;
  let totalCgstPaise = 0n;
  let totalSgstPaise = 0n;
  let totalIgstPaise = 0n;
  let totalInvoicePaise = 0n;

  for (const d of sorted) {
    totalTaxablePaise += BigInt(d.taxable_value_paise);
    totalCgstPaise += BigInt(d.cgst_paise);
    totalSgstPaise += BigInt(d.sgst_paise);
    totalIgstPaise += BigInt(d.igst_paise);
    totalInvoicePaise += BigInt(d.total_invoice_paise);
  }

  const csv = formatGstr1Csv(
    sorted.map((d) => ({
      docType: d.doc_type,
      documentNumber: d.document_number,
      businessDate: d.business_date,
      recipientGstin: d.recipient_gstin,
      recipientName: d.recipient_name,
      placeOfSupplyStateCode: d.place_of_supply_state_code,
      supplyScope: d.supply_scope,
      hsnSacCode: d.hsn_sac_code,
      gstRateBps: d.gst_rate_bps,
      taxableValuePaise: d.taxable_value_paise,
      cgstPaise: d.cgst_paise,
      sgstPaise: d.sgst_paise,
      igstPaise: d.igst_paise,
      totalInvoicePaise: d.total_invoice_paise,
    }))
  );

  return {
    billingMonth,
    tenantId: claims.tenantId,
    documentCount: sorted.length,
    totals: {
      taxableValuePaise: totalTaxablePaise.toString(),
      cgstPaise: totalCgstPaise.toString(),
      sgstPaise: totalSgstPaise.toString(),
      igstPaise: totalIgstPaise.toString(),
      totalInvoicePaise: totalInvoicePaise.toString(),
    },
    documents: sorted,
    csv,
  };
}
