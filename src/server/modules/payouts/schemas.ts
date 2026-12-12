import { z } from 'zod';

export const BeneficiaryTypeSchema = z.enum(['FISHERMAN', 'AUCTIONEER', 'HMS', 'COOP']);

export const CreatePayoutBatchBodySchema = z
  .object({
    beneficiaryTypes: z.array(BeneficiaryTypeSchema).min(1).max(4).optional(),
  })
  .optional()
  .default({});

export const PayoutFileQuerySchema = z.object({
  format: z.enum(['FEDERAL_BANK', 'SBI_CINB', 'RAZORPAYX']).default('FEDERAL_BANK'),
});

export const ReconcileBatchParamsSchema = z.object({
  batchId: z.string().min(1),
});

export const ReconcileBatchBodySchema = z.object({
  bankUtr: z.unknown(),
  confirmTotalPaise: z.unknown().optional(),
});

export const ReconcileBatchItemsBodySchema = z.object({
  items: z
    .array(
      z.object({
        itemId: z.string().min(2).max(80),
        status: z.enum(['PAID', 'FAILED', 'RETURNED']),
        bankUtr: z.string().max(64).optional(),
        reason: z.string().max(300).optional(),
      })
    )
    .min(1)
    .max(500),
});

export const BuyerReceiptParamsSchema = z.object({
  buyerId: z.string().min(1),
});

export const BuyerReceiptBodySchema = z.object({
  amountPaise: z.union([
    z.number().int().positive(),
    z.string().regex(/^[1-9]\d*$/),
  ]),
  paymentChannel: z
    .enum(['UPI_ESCROW', 'NEFT', 'RTGS', 'IMPS', 'NODAL_TRANSFER'])
    .optional()
    .default('NEFT'),
  referenceNo: z.string().min(2).max(120).optional(),
  paymentReference: z.string().min(2).max(120).optional(),
});

const NonNegPaiseString = z.union([
  z.number().int().nonnegative(),
  z.string().regex(/^\d+$/),
]);

export const UpiTopupWebhookBodySchema = z.object({
  eventId: z.string().min(3).max(120),
  tenantId: z.string().min(3).max(80),
  buyerId: z.string().min(2).max(80),
  amountPaise: z.union([
    z.number().int().positive(),
    z.string().regex(/^[1-9]\d*$/),
  ]),
  npciUtr: z.string().min(6).max(64),
  payerVpa: z.string().min(3).max(120),
  timestampSec: z.number().int().positive(),
});

export const CreateTripSettlementBodySchema = z.object({
  vesselId: z.string().min(2).max(80),
  tripDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  netProceedsPaise: NonNegPaiseString,
  dieselPaise: NonNegPaiseString.optional().default(0),
  icePaise: NonNegPaiseString.optional().default(0),
  harbourFeesPaise: NonNegPaiseString.optional().default(0),
  provisionsPaise: NonNegPaiseString.optional().default(0),
  boatSharePct: z.number().int().min(0).max(100),
  crewCount: z.number().int().min(1).max(60),
  notes: z.string().max(400).optional(),
});

export const ProposeBonusReleaseBodySchema = z
  .object({
    releaseLabel: z.string().trim().min(3).max(160).optional(),
    releaseYear: z.number().int().min(2020).max(2100).optional(),
    releaseMonth: z.number().int().min(1).max(12).optional(),
  })
  .optional()
  .default({});

export const BonusReleaseParamsSchema = z.object({
  releaseId: z.string().min(3).max(80),
});

export const ApproveBonusReleaseBodySchema = z
  .object({
    approvalNote: z.string().trim().max(400).optional(),
  })
  .optional()
  .default({});

export const UpdateBonusScheduleBodySchema = z.object({
  releaseMonth: z.number().int().min(1).max(12),
});

