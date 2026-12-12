import { z } from 'zod';

export const BeneficiaryTypeSchema = z.enum(['FISHERMAN', 'AUCTIONEER', 'HMS', 'COOP']);

export const ListBeneficiaryBankAccountsQuerySchema = z.object({
  beneficiaryType: BeneficiaryTypeSchema.optional(),
  beneficiaryEntityId: z.string().min(1).max(80).optional(),
  includeInactive: z
    .enum(['true', 'false', '1', '0'])
    .optional()
    .transform((v) => v === 'true' || v === '1'),
});

export const CreateBeneficiaryBankAccountBodySchema = z.object({
  beneficiaryType: BeneficiaryTypeSchema,
  beneficiaryEntityId: z.string().min(2).max(80),
  holderName: z.string().min(2).max(120),
  ifscCode: z.string().min(11).max(15),
  accountNumber: z.string().min(9).max(24),
  bankName: z.string().max(100).optional(),
  branchName: z.string().max(100).optional(),
});

export const BankAccountIdParamsSchema = z.object({
  bankAccountId: z.string().min(3).max(80),
});

export const ManualVerifyBankAccountBodySchema = z.object({
  verificationNote: z.string().min(4).max(300),
});

export const BuyerPaymentIntentParamsSchema = z.object({
  buyerId: z.string().min(2).max(80),
});

export const CreateBuyerPaymentIntentBodySchema = z.object({
  amountPaise: z.union([
    z.number().int().positive(),
    z.string().regex(/^[1-9]\d*$/),
  ]),
  channel: z
    .enum(['UPI_QR', 'PAYMENT_LINK', 'VIRTUAL_ACCOUNT'])
    .optional()
    .default('UPI_QR'),
  description: z.string().max(200).optional(),
});
