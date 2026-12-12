import { route } from '@server/platform/http-route.ts';
import {
  deactivateBeneficiaryBankAccount,
  listBeneficiaryBankAccounts,
  registerBeneficiaryBankAccount,
  verifyBankAccountManuallyDualOperator,
  verifyBankAccountViaPennyDrop,
} from './bank-accounts.ts';
import {
  createBuyerPaymentIntent,
  getBuyerPaymentIntents,
  handleProviderPaymentWebhook,
} from './payment-intents.ts';
import {
  BankAccountIdParamsSchema,
  BuyerPaymentIntentParamsSchema,
  CreateBeneficiaryBankAccountBodySchema,
  CreateBuyerPaymentIntentBodySchema,
  ListBeneficiaryBankAccountsQuerySchema,
  ManualVerifyBankAccountBodySchema,
} from './schemas.ts';

export const paymentsRoutes = [
  route({
    method: 'GET',
    path: '/api/v1/beneficiary-bank-accounts',
    roles: ['ACCOUNTANT', 'HARBOUR_ADMIN', 'SUPER_ADMIN'],
    summary: 'List beneficiary bank accounts with masked account numbers and verification status',
    tags: ['payments'],
    query: ListBeneficiaryBankAccountsQuerySchema,
    useReadReplica: true,
    handler: async (ctx) => {
      const items = await listBeneficiaryBankAccounts(ctx.db, {
        tenantId: ctx.auth!.tenantId,
        beneficiaryType: ctx.query.beneficiaryType,
        beneficiaryEntityId: ctx.query.beneficiaryEntityId,
        includeInactive: ctx.query.includeInactive,
      });
      return { items };
    },
  }),

  route({
    method: 'POST',
    path: '/api/v1/beneficiary-bank-accounts',
    roles: ['ACCOUNTANT', 'HARBOUR_ADMIN', 'SUPER_ADMIN'],
    summary: 'Register encrypted beneficiary bank account (fisherman, auctioneer, HMS, or co-op)',
    tags: ['payments'],
    body: CreateBeneficiaryBankAccountBodySchema,
    audit: 'BENEFICIARY_BANK_ACCOUNT_CREATED',
    handler: async (ctx) => {
      const created = await registerBeneficiaryBankAccount(ctx.db, {
        tenantId: ctx.auth!.tenantId,
        actorUserId: ctx.auth!.sub,
        actorRole: ctx.auth!.role,
        beneficiaryType: ctx.body.beneficiaryType,
        beneficiaryEntityId: ctx.body.beneficiaryEntityId,
        holderName: ctx.body.holderName,
        ifscCode: ctx.body.ifscCode,
        accountNumber: ctx.body.accountNumber,
        bankName: ctx.body.bankName,
        branchName: ctx.body.branchName,
      });
      return { status: 201, body: created };
    },
  }),

  route({
    method: 'POST',
    path: '/api/v1/beneficiary-bank-accounts/:bankAccountId/verify-penny-drop',
    roles: ['ACCOUNTANT', 'HARBOUR_ADMIN', 'SUPER_ADMIN'],
    summary: 'Verify beneficiary bank account via configured penny-drop provider (RazorpayX)',
    tags: ['payments'],
    params: BankAccountIdParamsSchema,
    audit: 'BENEFICIARY_BANK_PENNY_DROP_VERIFIED',
    handler: async (ctx) =>
      verifyBankAccountViaPennyDrop(ctx.db, {
        tenantId: ctx.auth!.tenantId,
        actorUserId: ctx.auth!.sub,
        actorRole: ctx.auth!.role,
        bankAccountId: ctx.params.bankAccountId,
      }),
  }),

  route({
    method: 'POST',
    path: '/api/v1/beneficiary-bank-accounts/:bankAccountId/verify-manual',
    roles: ['ACCOUNTANT', 'HARBOUR_ADMIN', 'SUPER_ADMIN'],
    summary: 'Audited two-operator manual bank account verification (Key 1 -> Key 2)',
    tags: ['payments'],
    params: BankAccountIdParamsSchema,
    body: ManualVerifyBankAccountBodySchema,
    audit: 'BENEFICIARY_BANK_MANUAL_VERIFY',
    handler: async (ctx) =>
      verifyBankAccountManuallyDualOperator(ctx.db, {
        tenantId: ctx.auth!.tenantId,
        actorUserId: ctx.auth!.sub,
        actorRole: ctx.auth!.role,
        bankAccountId: ctx.params.bankAccountId,
        verificationNote: ctx.body.verificationNote,
      }),
  }),

  route({
    method: 'DELETE',
    path: '/api/v1/beneficiary-bank-accounts/:bankAccountId',
    roles: ['ACCOUNTANT', 'HARBOUR_ADMIN', 'SUPER_ADMIN'],
    summary: 'Deactivate beneficiary bank account',
    tags: ['payments'],
    params: BankAccountIdParamsSchema,
    audit: 'BENEFICIARY_BANK_ACCOUNT_DEACTIVATED',
    handler: async (ctx) =>
      deactivateBeneficiaryBankAccount(ctx.db, {
        tenantId: ctx.auth!.tenantId,
        actorUserId: ctx.auth!.sub,
        actorRole: ctx.auth!.role,
        bankAccountId: ctx.params.bankAccountId,
      }),
  }),

  route({
    method: 'GET',
    path: '/api/v1/buyers/:buyerId/payment-intents',
    roles: ['WHOLESALE_BUYER', 'ACCOUNTANT', 'HARBOUR_ADMIN', 'SUPER_ADMIN'],
    summary: 'List buyer escrow top-up payment intents',
    tags: ['payments'],
    params: BuyerPaymentIntentParamsSchema,
    useReadReplica: true,
    handler: async (ctx) => {
      const items = await getBuyerPaymentIntents(ctx.db, {
        tenantId: ctx.auth!.tenantId,
        actorRole: ctx.auth!.role,
        actorEntityRefId: ctx.auth!.entityRefId,
        buyerId: ctx.params.buyerId,
      });
      return { items };
    },
  }),

  route({
    method: 'POST',
    path: '/api/v1/buyers/:buyerId/payment-intents',
    roles: ['WHOLESALE_BUYER', 'ACCOUNTANT', 'HARBOUR_ADMIN', 'SUPER_ADMIN'],
    summary: 'Create provider-backed buyer escrow top-up payment intent (UPI QR / Payment Link / Virtual Account)',
    tags: ['payments'],
    params: BuyerPaymentIntentParamsSchema,
    body: CreateBuyerPaymentIntentBodySchema,
    audit: 'BUYER_PAYMENT_INTENT_CREATED',
    handler: async (ctx) => {
      const created = await createBuyerPaymentIntent(ctx.db, {
        tenantId: ctx.auth!.tenantId,
        actorUserId: ctx.auth!.sub,
        actorRole: ctx.auth!.role,
        actorEntityRefId: ctx.auth!.entityRefId,
        buyerId: ctx.params.buyerId,
        amountPaise: BigInt(String(ctx.body.amountPaise)),
        channel: ctx.body.channel,
        description: ctx.body.description,
      });
      return { status: 201, body: created };
    },
  }),

  route({
    method: 'POST',
    path: '/api/v1/webhooks/payments/razorpay',
    roles: 'PUBLIC',
    summary: 'Razorpay payment webhook (X-Razorpay-Signature signed with PAYMENTS_WEBHOOK_SECRET)',
    tags: ['payments'],
    handler: async (ctx) => {
      const rawBuf = (ctx.req as unknown as { rawBodyBuffer?: Buffer }).rawBodyBuffer;
      const rawBody = rawBuf ? rawBuf.toString('utf8') : JSON.stringify(ctx.body ?? {});
      const signatureHeader = String(ctx.req.headers['x-razorpay-signature'] ?? '');
      const result = await handleProviderPaymentWebhook(ctx.platformDb, ctx.rawDb, {
        rawBody,
        parsedBody: (ctx.body ?? {}) as Record<string, unknown>,
        signatureHeader,
      });
      return { status: result.status, body: result.body as Record<string, unknown> };
    },
  }),
];
