import { z } from 'zod';
import { KeysetQuerySchema } from '@server/platform/pagination.ts';
import { ACT_16_2021_CITATIONS } from '@shared/contracts/statute.ts';

export const ListLotsQuerySchema = KeysetQuerySchema.extend({
  status: z.string().optional(),
  vesselId: z.string().min(1).optional(),
  speciesId: z.string().min(1).optional(),
  fishermanId: z.string().min(1).optional(),
  businessDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  floorId: z.string().min(1).optional(),
});

export const ListOpenLotsQuerySchema = z.object({
  cursor: z.string().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(500).optional(),
  status: z
    .enum([
      'ALL_OPEN',
      'WEIGHED_PENDING_INSPECTION',
      'OPEN_FOR_AUCTION',
      'PARTIALLY_SOLD',
      'UNSOLD',
    ])
    .optional()
    .default('ALL_OPEN'),
  businessDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  floorId: z.string().min(1).optional(),
  speciesId: z.string().min(1).optional(),
  includeAllDates: z
    .enum(['true', 'false', '1', '0'])
    .optional()
    .transform((v) => v === 'true' || v === '1'),
});

export const CreateLotBodySchema = z.object({
  vesselId: z.string().optional(),
  speciesId: z.string().optional(),
  totalBoxes: z.number().optional(),
  netGrams: z.union([z.number(), z.string()]).optional(),
  coreTempC: z.number().optional(),
  weightSource: z.string().optional(),
  supervisorPin: z.string().optional(),
  floorId: z.string().min(1).optional(),
});

export const LotIdParamsSchema = z.object({
  lotId: z.string().min(1),
});

export const InspectLotBodySchema = z
  .object({
    grade: z
      .enum(['A_EXPORT', 'A_DOMESTIC', 'B_PROCESS', 'REJECTED_UNFIT'])
      .optional(),
    inspectionGrade: z
      .enum(['A_EXPORT', 'A_DOMESTIC', 'B_PROCESS', 'REJECTED_UNFIT'])
      .optional(),
    coreTempC: z.number().finite().min(-30).max(50).optional().default(2.0),
    notes: z
      .string()
      .max(500)
      .optional()
      .default(`Inspected under ${ACT_16_2021_CITATIONS.QUALITY_INSPECTION_GATE}`),
    overrideReason: z.string().max(500).optional(),
  })
  .refine((d) => Boolean(d.grade || d.inspectionGrade), {
    message: 'grade (or inspectionGrade) is required',
    path: ['grade'],
  });

export const VoidLotBodySchema = z.object({
  reason: z.string().trim().min(5, 'Void reason must be at least 5 characters').max(400),
});

export const WithdrawLotBodySchema = z.object({
  reason: z.string().trim().min(3, 'Withdrawal reason is required').max(400),
});

export const CorrectLotWeightBodySchema = z.object({
  netGrams: z.union([z.number().int().positive(), z.string().regex(/^[1-9]\d*$/)]),
  totalBoxes: z.number().int().positive().optional(),
  reason: z.string().trim().min(5, 'Weight correction reason must be at least 5 characters').max(400),
});

export const AiAssistBodySchema = z.object({
  speciesNameEn: z.string().optional(),
  coreTempC: z.number().optional(),
  inspectorNotes: z.string().optional(),
});

export const ReprintLotSlipBodySchema = z.object({
  slipType: z
    .enum(['LOT_LABEL', 'BUYER_SALE_SLIP', 'FISHERMAN_SETTLEMENT_SLIP'])
    .optional()
    .default('LOT_LABEL'),
  paperSize: z.enum(['58mm', '80mm', 'A4']).optional().default('80mm'),
  reason: z.string().max(250).optional().default('Dockside thermal slip reprint'),
});

export const VerifyLotQrBodySchema = z
  .object({
    lotId: z.string().min(1).optional(),
    lotCode: z.string().min(1).optional(),
    qrSignature: z.string().min(8).optional(),
    rawQrPayload: z.string().min(4).optional(),
  })
  .refine(
    (d) => Boolean(d.lotId || d.lotCode || d.rawQrPayload),
    {
      message: 'Provide lotId, lotCode, or rawQrPayload to verify a dockside gate pass',
      path: ['lotCode'],
    }
  );
