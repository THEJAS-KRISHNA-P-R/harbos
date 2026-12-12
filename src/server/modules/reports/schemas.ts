import { z } from 'zod';

export const ReportParamsSchema = z.object({
  reportType: z.enum([
    'daily-auction',
    'fisherman-statement',
    'statutory-apportionment',
    'buyer-ledger',
    'payout-reconciliation',
    'bonus-escrow-release',
  ]),
});

export const ReportQuerySchema = z.object({
  from: z.string().optional(),
  to: z.string().optional(),
  fishermanId: z.string().optional(),
  format: z.enum(['json', 'csv']).optional().default('json'),
  page: z.coerce.number().int().min(1).optional().default(1),
  pageSize: z.coerce.number().int().min(1).max(500).optional().default(100),
});

export const ShadowDiffBodySchema = z.object({
  csvText: z.string().min(1),
});

export const TrawlBanQuerySchema = z.object({
  asOfDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
});

export const UpsertTrawlBanBodySchema = z.object({
  windowId: z.string().min(3).max(60).optional(),
  seasonLabel: z.string().min(3).max(120),
  startsOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  endsOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  exemptVesselClasses: z
    .string()
    .min(2)
    .max(240)
    .optional()
    .default('TRADITIONAL_NON_MOTORIZED,ARTISANAL_OUTBOARD'),
  advisoryNote: z.string().min(4).max(400),
  isActive: z.boolean().optional().default(true),
});

