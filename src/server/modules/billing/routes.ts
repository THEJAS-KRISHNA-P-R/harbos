import { route } from '@server/platform/http-route.ts';
import {
  evaluateSaasGraceBodySchema,
  generateSaasInvoiceBodySchema,
  gstAllocationParamsSchema,
  gstDocumentIdParamsSchema,
  gstr1QuerySchema,
  listGstDocumentsQuerySchema,
  listSaasInvoicesQuerySchema,
  markSaasInvoicePaidBodySchema,
  saasInvoiceIdParamsSchema,
  saasTenantParamsSchema,
  upsertSaasSubscriptionBodySchema,
} from './schemas.ts';
import {
  exportMonthlyGstr1,
  generateGstDocumentsForAllocation,
  getGstDocumentPdf,
  listGstDocuments,
} from './gst-service.ts';
import {
  evaluateSaasGracePeriods,
  generateMonthlySaasInvoice,
  listSaasInvoices,
  listSaasSubscriptions,
  markSaasInvoicePaid,
  upsertSaasSubscription,
} from './saas-service.ts';

export const billingRoutes = [
  route({
    method: 'GET',
    path: '/api/v1/gst-documents',
    roles: ['SUPER_ADMIN', 'HARBOUR_ADMIN', 'ACCOUNTANT', 'WHOLESALE_BUYER'],
    summary: 'List GST Tax Invoices, Bills of Supply, and SaaS Tax Invoices',
    tags: ['Billing'],
    query: listGstDocumentsQuerySchema,
    handler: async (ctx) => listGstDocuments(ctx.db, ctx.auth!, ctx.query),
  }),

  route({
    method: 'POST',
    path: '/api/v1/gst-documents/from-allocation/:allocationId',
    roles: ['SUPER_ADMIN', 'HARBOUR_ADMIN', 'ACCOUNTANT'],
    summary: 'Issue gap-free Bill of Supply (fish HSN 0302) and Tax Invoice (buyer fee + GST) for an allocation',
    tags: ['Billing'],
    params: gstAllocationParamsSchema,
    handler: async (ctx) =>
      generateGstDocumentsForAllocation(
        ctx.db,
        ctx.auth!,
        ctx.params.allocationId
      ),
  }),

  route({
    method: 'GET',
    path: '/api/v1/gst-documents/gstr1',
    roles: ['SUPER_ADMIN', 'HARBOUR_ADMIN', 'ACCOUNTANT'],
    summary: 'Export monthly GSTR-1-ready CSV or JSON summary using policy rates and HSN/SAC codes',
    tags: ['Billing'],
    query: gstr1QuerySchema,
    handler: async (ctx) => {
      const report = await exportMonthlyGstr1(ctx.db, ctx.auth!, ctx.query.month);
      if (ctx.query.format === 'json') {
        return {
          status: 200,
          body: {
            billingMonth: report.billingMonth,
            tenantId: report.tenantId,
            documentCount: report.documentCount,
            totals: report.totals,
            documents: report.documents,
          },
        };
      }
      return {
        status: 200,
        body: {
          billingMonth: report.billingMonth,
          tenantId: report.tenantId,
          documentCount: report.documentCount,
          totals: report.totals,
          documents: report.documents,
        },
        rawText: report.csv,
        headers: {
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': `attachment; filename="GSTR1-${report.tenantId}-${report.billingMonth}.csv"`,
        },
      };
    },
  }),

  route({
    method: 'GET',
    path: '/api/v1/gst-documents/:documentId/pdf',
    roles: ['SUPER_ADMIN', 'HARBOUR_ADMIN', 'ACCOUNTANT', 'WHOLESALE_BUYER'],
    summary: 'Download server-generated PDF 1.4 for a Tax Invoice, Bill of Supply, or SaaS Tax Invoice',
    tags: ['Billing'],
    params: gstDocumentIdParamsSchema,
    handler: async (ctx) => {
      const rendered = await getGstDocumentPdf(
        ctx.db,
        ctx.platformDb,
        ctx.auth!,
        ctx.params.documentId
      );
      const safeDoc = rendered.documentNumber.replace(/[^A-Z0-9_-]/gi, '-');
      return {
        status: 200,
        body: { documentNumber: rendered.documentNumber },
        rawBuffer: rendered.pdfBuffer,
        headers: {
          'Content-Type': 'application/pdf',
          'Content-Disposition': `attachment; filename="${safeDoc}.pdf"`,
          'Content-Length': String(rendered.pdfBuffer.length),
        },
      };
    },
  }),

  route({
    method: 'GET',
    path: '/api/v1/saas/subscriptions',
    roles: ['SUPER_ADMIN', 'HARBOUR_ADMIN', 'ACCOUNTANT'],
    summary: 'List Mode A SaaS billing subscriptions',
    tags: ['SaaS Billing'],
    handler: async (ctx) => listSaasSubscriptions(ctx.platformDb, ctx.auth!),
  }),

  route({
    method: 'PUT',
    path: '/api/v1/saas/subscriptions/:tenantId',
    roles: ['SUPER_ADMIN'],
    summary: 'Configure Mode A SaaS plan/fee and grace period for a harbour (blocks revenue-share without legal sign-off)',
    tags: ['SaaS Billing'],
    params: saasTenantParamsSchema,
    body: upsertSaasSubscriptionBodySchema,
    handler: async (ctx) =>
      upsertSaasSubscription(
        ctx.platformDb,
        ctx.auth!,
        ctx.params.tenantId,
        ctx.body
      ),
  }),

  route({
    method: 'GET',
    path: '/api/v1/saas/invoices',
    roles: ['SUPER_ADMIN', 'HARBOUR_ADMIN', 'ACCOUNTANT'],
    summary: 'List monthly platform SaaS invoices',
    tags: ['SaaS Billing'],
    query: listSaasInvoicesQuerySchema,
    handler: async (ctx) => listSaasInvoices(ctx.platformDb, ctx.auth!, ctx.query),
  }),

  route({
    method: 'POST',
    path: '/api/v1/saas/invoices/generate',
    roles: ['SUPER_ADMIN'],
    summary: 'Generate a monthly Mode A platform SaaS Tax Invoice via the shared GST engine',
    tags: ['SaaS Billing'],
    body: generateSaasInvoiceBodySchema,
    handler: async (ctx) =>
      generateMonthlySaasInvoice(ctx.platformDb, ctx.auth!, ctx.body),
  }),

  route({
    method: 'POST',
    path: '/api/v1/saas/invoices/:saasInvoiceId/mark-paid',
    roles: ['SUPER_ADMIN'],
    summary: 'Mark a SaaS invoice PAID and automatically restore tenant if suspended for non-payment',
    tags: ['SaaS Billing'],
    params: saasInvoiceIdParamsSchema,
    body: markSaasInvoicePaidBodySchema,
    handler: async (ctx) =>
      markSaasInvoicePaid(
        ctx.platformDb,
        ctx.auth!,
        ctx.params.saasInvoiceId,
        ctx.body.paymentRef
      ),
  }),

  route({
    method: 'POST',
    path: '/api/v1/saas/billing/evaluate-grace',
    roles: ['SUPER_ADMIN'],
    summary: 'Evaluate unpaid SaaS invoices against due and grace-period deadlines (auto-suspends past grace)',
    tags: ['SaaS Billing'],
    body: evaluateSaasGraceBodySchema,
    handler: async (ctx) =>
      evaluateSaasGracePeriods(ctx.platformDb, ctx.auth!, ctx.body),
  }),
];
