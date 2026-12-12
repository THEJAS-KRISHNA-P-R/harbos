import { z } from 'zod';
import { KeysetQuerySchema } from '@server/platform/pagination.ts';

export const ProvisionTenantBodySchema = z.object({
  slug: z.string().optional(),
  shortCode: z.string().min(2).max(6).optional(),
  nameEn: z.string().optional(),
  nameMl: z.string().optional(),
  centreType: z
    .enum(['KERALA_HARBOUR', 'KERALA_LANDING_CENTRE', 'KERALA_MARKET', 'INDIA_COOP'])
    .optional(),
  floorEnforcement: z.enum(['BLOCK', 'WARN', 'OFF']).optional(),
});

export const ProvisionTenantUserParamsSchema = z.object({
  tenantId: z.string().min(1),
});

export const ProvisionTenantUserBodySchema = z.object({
  phoneE164: z.string().optional(),
  fullName: z.string().optional(),
  role: z.string().optional(),
  entityRefId: z.string().nullable().optional(),
  pinCode: z.string().optional(),
  preferredLocale: z.enum(['ml', 'en']).optional(),
});

export const CreatePolicyBodySchema = z.object({
  commercialMode: z.string().optional(),
  commissionBps: z.number().optional(),
  auctioneerShareBps: z.number().optional(),
  hmsShareBps: z.number().optional(),
  fisherBonusShareBps: z.number().optional(),
  coopShareBps: z.number().optional(),
  notificationRef: z.string().optional(),
  legalSignoffRef: z.string().nullable().optional(),
  legalSignoffDate: z.string().nullable().optional(),
});

export const FishermanIdParamsSchema = z.object({
  fishermanId: z.string().min(1),
});

export const BuyerSummaryParamsSchema = z.object({
  buyerId: z.string().min(1),
});

export const ScopedPassbookQuerySchema = KeysetQuerySchema;
