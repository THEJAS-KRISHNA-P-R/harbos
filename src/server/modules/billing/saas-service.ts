import crypto from 'node:crypto';
import { auditInTx, withPlatform, type DbPort } from '@server/ports/db.ts';
import { AppError } from '@server/platform/errors.ts';
import {
  clearAuthTenantCache,
  type AuthSessionClaims,
} from '@server/platform/auth.ts';
import { invalidateLedgerAuditSqlLruCache } from '@server/modules/ledger/index.ts';
import { businessDate } from '@shared/domain/business-date.ts';
import { ACT_16_2021_CITATIONS } from '@shared/contracts/statute.ts';
import {
  addDaysToBusinessDate,
  extractStateCodeFromGstin,
} from '@shared/domain/gst-invoice.ts';
import { issueGstDocumentInTx } from './gst-service.ts';
import {
  applySaasGraceOutcomeInTx,
  fetchTenantActivePolicyForSaasInTx,
  findSaasInvoiceByTenantMonthInTx,
  insertSaasInvoiceInTx,
  listSaasInvoicesInTx,
  listSaasSubscriptionsInTx,
  listUnpaidSaasInvoicesForGraceInTx,
  markSaasInvoicePaidInTx,
  upsertSaasSubscriptionInTx,
} from './repo.ts';

const PLATFORM_SUPPLIER = {
  legalName: 'HarbourOS Platform Technologies Pvt Ltd',
  gstin: '32AABCH1234F1Z5',
  stateCode: '32',
} as const;

export async function listSaasSubscriptions(
  platformDb: DbPort,
  claims: AuthSessionClaims
) {
  const tenantFilter = claims.role === 'SUPER_ADMIN' ? undefined : claims.tenantId;
  const subscriptions = await withPlatform(
    platformDb,
    (tx) => listSaasSubscriptionsInTx(tx, tenantFilter),
    { readOnly: true }
  );
  return { subscriptions, total: subscriptions.length };
}

export async function upsertSaasSubscription(
  platformDb: DbPort,
  claims: AuthSessionClaims,
  tenantId: string,
  input: {
    planCode: string;
    planName: string;
    commercialMode: 'FIXED_SAAS_ONLY' | 'INSTITUTIONAL_TECH_SHARE' | 'BUYER_SERVICE_FEE';
    monthlyFeePaise: string | number;
    gracePeriodDays: number;
    legalSignoffRef?: string | null | undefined;
  }
) {
  const nowIso = new Date().toISOString();
  const subscriptionId = `SUB-${crypto.randomUUID().slice(0, 12).toUpperCase()}`;
  const monthlyFeePaiseStr = BigInt(String(input.monthlyFeePaise)).toString();
  const legalSignoffRef = input.legalSignoffRef?.trim() || null;

  const saved = await withPlatform(platformDb, async (tx) => {
    const policy = await fetchTenantActivePolicyForSaasInTx(tx, tenantId);
    if (!policy) {
      throw new AppError(
        'NOT_FOUND',
        `Tenant ${tenantId} does not have an active commission policy`,
        404
      );
    }

    // Mode A guardrail: revenue-share / service-fee commercial modes are strictly blocked
    // unless both the tenant's active policy mode matches AND legal sign-off is recorded.
    if (input.commercialMode !== 'FIXED_SAAS_ONLY') {
      const hasPolicyMatch = policy.commercial_mode === input.commercialMode;
      const hasPolicyLegalSignoff = Boolean(
        policy.legal_signoff_ref && policy.legal_signoff_date
      );
      if (!hasPolicyMatch || !hasPolicyLegalSignoff || !legalSignoffRef) {
        throw new AppError(
          'REVENUE_SHARE_SIGNOFF_REQUIRED',
          `Commercial mode ${input.commercialMode} is blocked under ${ACT_16_2021_CITATIONS.COMMERCIAL_MODE_SIGNOFF_GATE}. Enable matching policy mode with legal_signoff_ref and legal_signoff_date first.`,
          422
        );
      }
    }

    const row = await upsertSaasSubscriptionInTx(tx, {
      subscriptionId,
      tenantId,
      planCode: input.planCode,
      planName: input.planName,
      commercialMode: input.commercialMode,
      monthlyFeePaise: monthlyFeePaiseStr,
      gracePeriodDays: input.gracePeriodDays,
      legalSignoffRef,
      nowIso,
    });

    await auditInTx(tx, {
      tenantId,
      actorUserId: claims.sub,
      actorRole: claims.role,
      actionCode: 'SAAS_SUBSCRIPTION_UPSERTED',
      targetType: 'SAAS_SUBSCRIPTION',
      targetId: row.subscription_id,
      details: {
        planCode: row.plan_code,
        commercialMode: row.commercial_mode,
        monthlyFeePaise: row.monthly_fee_paise,
        gracePeriodDays: row.grace_period_days,
        legalSignoffRef: row.legal_signoff_ref,
      },
    });

    return row;
  });

  invalidateLedgerAuditSqlLruCache(tenantId);
  return { subscription: saved };
}

export async function listSaasInvoices(
  platformDb: DbPort,
  claims: AuthSessionClaims,
  query: { tenantId?: string | undefined; billingMonth?: string | undefined }
) {
  const effectiveTenantId =
    claims.role === 'SUPER_ADMIN' ? query.tenantId : claims.tenantId;
  const invoices = await withPlatform(
    platformDb,
    (tx) =>
      listSaasInvoicesInTx(tx, {
        tenantId: effectiveTenantId,
        billingMonth: query.billingMonth,
      }),
    { readOnly: true }
  );
  return { invoices, total: invoices.length };
}

export async function generateMonthlySaasInvoice(
  platformDb: DbPort,
  claims: AuthSessionClaims,
  input: {
    tenantId: string;
    billingMonth: string;
    issueDate?: string | undefined;
    dueDays?: number | undefined;
  }
) {
  const nowIso = new Date().toISOString();
  const issueDate = input.issueDate ?? businessDate(new Date());
  const dueDays = input.dueDays ?? 10;

  const result = await withPlatform(platformDb, async (tx) => {
    const existing = await findSaasInvoiceByTenantMonthInTx(
      tx,
      input.tenantId,
      input.billingMonth
    );
    if (existing) {
      return { invoice: existing, created: false };
    }

    const subs = await listSaasSubscriptionsInTx(tx, input.tenantId);
    const sub = subs[0];
    if (!sub) {
      throw new AppError(
        'NOT_FOUND',
        `No SaaS subscription configured for tenant ${input.tenantId}`,
        404
      );
    }

    const policy = await fetchTenantActivePolicyForSaasInTx(tx, input.tenantId);
    const sacCode = policy?.saas_sac_code ?? '998314';
    const gstRateBps = policy?.saas_gst_rate_bps ?? 1800;
    const recipientStateCode = extractStateCodeFromGstin(
      sub.tenant_gstin,
      sub.tenant_state_code ?? '32'
    );

    // Issue the monthly SaaS invoice using the exact same shared GST invoice engine!
    const gstDocRes = await issueGstDocumentInTx(tx, {
      tenantId: input.tenantId,
      shortCode: sub.tenant_short_code ?? 'HRB',
      docType: 'SAAS_TAX_INVOICE',
      businessDateStr: issueDate,
      billingMonth: input.billingMonth,
      referenceType: 'SAAS_SUBSCRIPTION',
      referenceId: `${input.tenantId}:${input.billingMonth}`,
      policyId: policy?.policy_id ?? null,
      supplierName: PLATFORM_SUPPLIER.legalName,
      supplierGstin: PLATFORM_SUPPLIER.gstin,
      supplierStateCode: PLATFORM_SUPPLIER.stateCode,
      recipientEntityId: input.tenantId,
      recipientName: sub.tenant_legal_name || sub.tenant_name_en || input.tenantId,
      recipientGstin: sub.tenant_gstin ?? null,
      placeOfSupplyStateCode: recipientStateCode,
      hsnSacCode: sacCode,
      gstRateBps,
      taxableValuePaise: BigInt(sub.monthly_fee_paise),
      lineDescription: `${sub.plan_name} (${sub.plan_code}) - Billing Month ${input.billingMonth}`,
      quantityLabel: '1 month',
      notes: `Mode A Fixed Monthly SaaS Subscription (Grace period: ${sub.grace_period_days} days after due date)`,
      actorUserId: claims.sub,
      actorRole: claims.role,
    });

    const dueDate = addDaysToBusinessDate(issueDate, dueDays);
    const graceUntilDate = addDaysToBusinessDate(dueDate, sub.grace_period_days);
    const saasInvoiceId = `SINV-${crypto.randomUUID().slice(0, 12).toUpperCase()}`;

    const invoice = await insertSaasInvoiceInTx(tx, {
      saasInvoiceId,
      tenantId: input.tenantId,
      subscriptionId: sub.subscription_id,
      gstDocumentId: gstDocRes.document.document_id,
      billingMonth: input.billingMonth,
      baseFeePaise: gstDocRes.document.taxable_value_paise,
      gstPaise: gstDocRes.document.total_tax_paise,
      totalPaise: gstDocRes.document.total_invoice_paise,
      dueDate,
      graceUntilDate,
      nowIso,
    });

    await auditInTx(tx, {
      tenantId: input.tenantId,
      actorUserId: claims.sub,
      actorRole: claims.role,
      actionCode: 'SAAS_INVOICE_GENERATED',
      targetType: 'SAAS_INVOICE',
      targetId: invoice.saas_invoice_id,
      details: {
        billingMonth: invoice.billing_month,
        gstDocumentId: invoice.gst_document_id,
        documentNumber: gstDocRes.document.document_number,
        totalPaise: invoice.total_paise,
        dueDate: invoice.due_date,
        graceUntilDate: invoice.grace_until_date,
      },
    });

    return {
      invoice: {
        ...invoice,
        document_number: gstDocRes.document.document_number,
      },
      gstDocument: gstDocRes.document,
      created: true,
    };
  });

  invalidateLedgerAuditSqlLruCache(input.tenantId);
  return result;
}

export async function markSaasInvoicePaid(
  platformDb: DbPort,
  claims: AuthSessionClaims,
  saasInvoiceId: string,
  paymentRef: string
) {
  const nowIso = new Date().toISOString();

  const updated = await withPlatform(platformDb, async (tx) => {
    const row = await markSaasInvoicePaidInTx(tx, {
      saasInvoiceId,
      paymentRef,
      nowIso,
    });
    if (!row) {
      throw new AppError('NOT_FOUND', `SaaS invoice ${saasInvoiceId} not found`, 404);
    }

    await auditInTx(tx, {
      tenantId: row.tenant_id,
      actorUserId: claims.sub,
      actorRole: claims.role,
      actionCode: 'SAAS_INVOICE_MARKED_PAID',
      targetType: 'SAAS_INVOICE',
      targetId: saasInvoiceId,
      details: {
        billingMonth: row.billing_month,
        paymentRef,
        paidAt: row.paid_at,
      },
    });

    return row;
  });

  clearAuthTenantCache(updated.tenant_id);
  invalidateLedgerAuditSqlLruCache(updated.tenant_id);
  return { invoice: updated };
}

export async function evaluateSaasGracePeriods(
  platformDb: DbPort,
  claims: AuthSessionClaims,
  input: { tenantId?: string | undefined; asOfDate?: string | undefined }
) {
  const asOfDate = input.asOfDate ?? businessDate(new Date());
  const nowIso = new Date().toISOString();

  const transitions = await withPlatform(platformDb, async (tx) => {
    const unpaid = await listUnpaidSaasInvoicesForGraceInTx(tx, input.tenantId);
    const results: Array<{
      saasInvoiceId: string;
      tenantId: string;
      billingMonth: string;
      action: 'WITHIN_DUE' | 'ENTERED_GRACE_PERIOD' | 'SUSPENDED_PAST_GRACE';
    }> = [];

    for (const inv of unpaid) {
      if (asOfDate > inv.grace_until_date) {
        const reason = `SaaS invoice ${inv.billing_month} unpaid past grace deadline (${inv.grace_until_date})`;
        await applySaasGraceOutcomeInTx(tx, {
          saasInvoiceId: inv.saas_invoice_id,
          tenantId: inv.tenant_id,
          outcome: 'SUSPEND',
          reason,
          nowIso,
        });
        await auditInTx(tx, {
          tenantId: inv.tenant_id,
          actorUserId: claims.sub,
          actorRole: claims.role,
          actionCode: 'SAAS_GRACE_EXPIRED_TENANT_SUSPENDED',
          targetType: 'TENANT',
          targetId: inv.tenant_id,
          details: {
            saasInvoiceId: inv.saas_invoice_id,
            billingMonth: inv.billing_month,
            graceUntilDate: inv.grace_until_date,
            asOfDate,
          },
        });
        results.push({
          saasInvoiceId: inv.saas_invoice_id,
          tenantId: inv.tenant_id,
          billingMonth: inv.billing_month,
          action: 'SUSPENDED_PAST_GRACE',
        });
      } else if (asOfDate > inv.due_date) {
        await applySaasGraceOutcomeInTx(tx, {
          saasInvoiceId: inv.saas_invoice_id,
          tenantId: inv.tenant_id,
          outcome: 'GRACE_PERIOD',
          reason: `Invoice ${inv.billing_month} past due date (${inv.due_date})`,
          nowIso,
        });
        await auditInTx(tx, {
          tenantId: inv.tenant_id,
          actorUserId: claims.sub,
          actorRole: claims.role,
          actionCode: 'SAAS_INVOICE_ENTERED_GRACE_PERIOD',
          targetType: 'SAAS_INVOICE',
          targetId: inv.saas_invoice_id,
          details: {
            billingMonth: inv.billing_month,
            dueDate: inv.due_date,
            graceUntilDate: inv.grace_until_date,
            asOfDate,
          },
        });
        results.push({
          saasInvoiceId: inv.saas_invoice_id,
          tenantId: inv.tenant_id,
          billingMonth: inv.billing_month,
          action: 'ENTERED_GRACE_PERIOD',
        });
      } else {
        results.push({
          saasInvoiceId: inv.saas_invoice_id,
          tenantId: inv.tenant_id,
          billingMonth: inv.billing_month,
          action: 'WITHIN_DUE',
        });
      }
    }

    return results;
  });

  for (const t of transitions) {
    if (t.action === 'SUSPENDED_PAST_GRACE') {
      clearAuthTenantCache(t.tenantId);
    }
    invalidateLedgerAuditSqlLruCache(t.tenantId);
  }

  return {
    asOfDate,
    evaluated: transitions.length,
    transitions,
  };
}
