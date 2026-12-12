import { z } from 'zod';

const billingMonthRe = /^\d{4}-(0[1-9]|1[0-2])$/;
const businessDateRe = /^\d{4}-\d{2}-\d{2}$/;

export const listGstDocumentsQuerySchema = z.object({
  docType: z
    .enum(['TAX_INVOICE', 'BILL_OF_SUPPLY', 'SAAS_TAX_INVOICE'])
    .optional(),
  billingMonth: z.string().regex(billingMonthRe, 'billingMonth must be YYYY-MM').optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
});

export const gstAllocationParamsSchema = z.object({
  allocationId: z.string().min(1).max(120),
});

export const gstDocumentIdParamsSchema = z.object({
  documentId: z.string().min(1).max(120),
});

export const gstr1QuerySchema = z.object({
  month: z.string().regex(billingMonthRe, 'month must be YYYY-MM'),
  format: z.enum(['csv', 'json']).optional().default('csv'),
});

export const saasTenantParamsSchema = z.object({
  tenantId: z.string().min(1).max(120),
});

export const upsertSaasSubscriptionBodySchema = z.object({
  planCode: z.string().trim().min(2).max(40).default('MODE_A_STANDARD'),
  planName: z.string().trim().min(3).max(120).default('HarbourOS Mode A Fixed Monthly Plan'),
  commercialMode: z
    .enum(['FIXED_SAAS_ONLY', 'INSTITUTIONAL_TECH_SHARE', 'BUYER_SERVICE_FEE'])
    .default('FIXED_SAAS_ONLY'),
  monthlyFeePaise: z.union([z.string().regex(/^\d+$/), z.number().int().nonnegative()]),
  gracePeriodDays: z.number().int().min(0).max(90).default(15),
  legalSignoffRef: z.string().trim().max(120).nullable().optional(),
});

export const listSaasInvoicesQuerySchema = z.object({
  tenantId: z.string().min(1).max(120).optional(),
  billingMonth: z.string().regex(billingMonthRe, 'billingMonth must be YYYY-MM').optional(),
});

export const generateSaasInvoiceBodySchema = z.object({
  tenantId: z.string().min(1).max(120),
  billingMonth: z.string().regex(billingMonthRe, 'billingMonth must be YYYY-MM'),
  issueDate: z.string().regex(businessDateRe, 'issueDate must be YYYY-MM-DD').optional(),
  dueDays: z.number().int().min(1).max(60).optional().default(10),
});

export const saasInvoiceIdParamsSchema = z.object({
  saasInvoiceId: z.string().min(1).max(120),
});

export const markSaasInvoicePaidBodySchema = z.object({
  paymentRef: z.string().trim().min(3).max(120),
});

export const evaluateSaasGraceBodySchema = z.object({
  tenantId: z.string().min(1).max(120).optional(),
  asOfDate: z.string().regex(businessDateRe, 'asOfDate must be YYYY-MM-DD').optional(),
});
