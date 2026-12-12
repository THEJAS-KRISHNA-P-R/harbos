import { route } from '@server/platform/http-route.ts';
import { invalidateLedgerAuditSqlLruCache } from '@server/modules/ledger/index.ts';
import { publishHarbourRealtimeEvent } from '@server/modules/realtime/index.ts';
import {
  ApproveBonusReleaseBodySchema,
  BonusReleaseParamsSchema,
  BuyerReceiptBodySchema,
  BuyerReceiptParamsSchema,
  CreatePayoutBatchBodySchema,
  CreateTripSettlementBodySchema,
  PayoutFileQuerySchema,
  ProposeBonusReleaseBodySchema,
  ReconcileBatchBodySchema,
  ReconcileBatchItemsBodySchema,
  ReconcileBatchParamsSchema,
  UpdateBonusScheduleBodySchema,
  UpiTopupWebhookBodySchema,
} from './schemas.ts';
import {
  createPayoutBatch,
  executeRobustBulkUtrReconcile,
  reconcileSinglePayoutBatch,
  recordBuyerReceipt,
} from './service.ts';
import { handleBankNodalWebhook } from './bank-nodal.ts';
import {
  getPayoutBatchItemsView,
  reconcilePayoutBatchItems,
  submitPayoutBatch,
} from './lifecycle.ts';
import {
  generateServerPayoutBatchFile,
  retryFailedPayoutBatchItems,
} from './payout-files.ts';
import {
  handleUpiEscrowTopupWebhook,
  listTripSettlements,
  recordTripSettlement,
} from './upi-topup.ts';
import {
  approveAndPayBonusEscrowRelease,
  listBonusEscrowReleases,
  proposeBonusEscrowRelease,
  updateBonusReleaseSchedule,
} from './bonus-release.ts';

export const payoutsRoutes = [
  route({
    method: 'POST',
    path: '/api/v1/payout-batches',
    roles: ['ACCOUNTANT', 'HARBOUR_ADMIN', 'SUPER_ADMIN'],
    summary: 'Generate atomic settlement payout batch across verified beneficiary accounts (fishermen, auctioneers, HMS, co-op)',
    tags: ['payouts'],
    body: CreatePayoutBatchBodySchema,
    audit: 'PAYOUT_BATCH_GENERATED',
    handler: async (ctx) => {
      const tenantId = ctx.auth!.tenantId;
      const result = await createPayoutBatch(ctx.db, {
        tenantId,
        actorUserId: ctx.auth!.sub,
        actorRole: ctx.auth!.role,
        actorFullName: ctx.auth!.fullName,
        beneficiaryTypes: ctx.body?.beneficiaryTypes,
      });
      invalidateLedgerAuditSqlLruCache(tenantId);
      publishHarbourRealtimeEvent({
        db: ctx.rawDb,
        tenantId,
        type: 'PAYOUT_BATCH_CREATED',
        targetId: result.batchId,
        actorName: ctx.auth!.fullName,
        summary: `Payout batch ${result.batchCode} generated`,
      });
      return {
        status: 201,
        body: result,
      };
    },
  }),

  route({
    method: 'GET',
    path: '/api/v1/payout-batches/:batchId/items',
    roles: ['ACCOUNTANT', 'HARBOUR_ADMIN', 'SUPER_ADMIN'],
    summary: 'List persisted payout batch items with masked bank accounts and reconciliation status',
    tags: ['payouts'],
    params: ReconcileBatchParamsSchema,
    useReadReplica: true,
    handler: async (ctx) =>
      getPayoutBatchItemsView(ctx.db, ctx.auth!.tenantId, ctx.params.batchId),
  }),

  route({
    method: 'GET',
    path: '/api/v1/payout-batches/:batchId/file',
    roles: ['ACCOUNTANT', 'HARBOUR_ADMIN', 'SUPER_ADMIN'],
    summary: 'Download verified server-side bank payout file (FEDERAL_BANK | SBI_CINB | RAZORPAYX)',
    tags: ['payouts'],
    params: ReconcileBatchParamsSchema,
    query: PayoutFileQuerySchema,
    readOnly: false,
    handler: async (ctx) => {
      const file = await generateServerPayoutBatchFile(ctx.db, {
        tenantId: ctx.auth!.tenantId,
        actorUserId: ctx.auth!.sub,
        actorRole: ctx.auth!.role,
        batchId: ctx.params.batchId,
        format: ctx.query.format,
      });
      return {
        status: 200,
        body: null,
        rawText: file.content,
        headers: {
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': `attachment; filename="${file.filename}"`,
          'X-Payout-Batch-Total-Paise': file.totalAmountPaise,
          'X-Payout-Row-Count': String(file.rowCount),
        },
      };
    },
  }),

  route({
    method: 'POST',
    path: '/api/v1/payout-batches/:batchId/submit',
    roles: ['ACCOUNTANT', 'HARBOUR_ADMIN', 'SUPER_ADMIN'],
    summary: 'Mark generated payout batch as SUBMITTED to nodal bank',
    tags: ['payouts'],
    params: ReconcileBatchParamsSchema,
    audit: 'PAYOUT_BATCH_SUBMITTED',
    handler: async (ctx) =>
      submitPayoutBatch(ctx.db, {
        tenantId: ctx.auth!.tenantId,
        actorUserId: ctx.auth!.sub,
        actorRole: ctx.auth!.role,
        batchId: ctx.params.batchId,
      }),
  }),

  route({
    method: 'POST',
    path: '/api/v1/payout-batches/:batchId/reconcile-items',
    roles: ['ACCOUNTANT', 'HARBOUR_ADMIN', 'SUPER_ADMIN'],
    summary: 'Reconcile individual payout items (PAID | FAILED | RETURNED) with compensating journals on failure',
    tags: ['payouts'],
    params: ReconcileBatchParamsSchema,
    body: ReconcileBatchItemsBodySchema,
    audit: 'PAYOUT_BATCH_ITEMS_RECONCILED',
    handler: async (ctx) => {
      const result = await reconcilePayoutBatchItems(ctx.db, {
        tenantId: ctx.auth!.tenantId,
        actorUserId: ctx.auth!.sub,
        actorRole: ctx.auth!.role,
        actorFullName: ctx.auth!.fullName,
        batchId: ctx.params.batchId,
        items: ctx.body.items,
      });
      publishHarbourRealtimeEvent({
        db: ctx.rawDb,
        tenantId: ctx.auth!.tenantId,
        type: 'PAYOUT_RECONCILED',
        targetId: result.batchId,
        actorName: ctx.auth!.fullName,
        summary: `Payout batch ${result.batchCode} item reconciliation (${result.lifecycleState})`,
      });
      return result;
    },
  }),

  route({
    method: 'POST',
    path: '/api/v1/payout-batches/:batchId/retry-failed',
    roles: ['ACCOUNTANT', 'HARBOUR_ADMIN', 'SUPER_ADMIN'],
    summary: 'Generate a new payout batch retrying FAILED or RETURNED items whose payables were restored',
    tags: ['payouts'],
    params: ReconcileBatchParamsSchema,
    audit: 'PAYOUT_BATCH_RETRY_GENERATED',
    handler: async (ctx) => {
      const result = await retryFailedPayoutBatchItems(ctx.db, {
        tenantId: ctx.auth!.tenantId,
        actorUserId: ctx.auth!.sub,
        actorRole: ctx.auth!.role,
        actorFullName: ctx.auth!.fullName,
        sourceBatchId: ctx.params.batchId,
      });
      publishHarbourRealtimeEvent({
        db: ctx.rawDb,
        tenantId: ctx.auth!.tenantId,
        type: 'PAYOUT_BATCH_CREATED',
        targetId: result.batchId,
        actorName: ctx.auth!.fullName,
        summary: `Retry payout batch ${result.batchCode} generated`,
      });
      return { status: 201, body: result };
    },
  }),

  route({
    method: 'POST',
    path: '/api/v1/payout-batches/:batchId/reconcile',
    roles: ['ACCOUNTANT', 'HARBOUR_ADMIN'],
    summary: 'Reconcile single payout batch with bank UTR',
    tags: ['payouts'],
    params: ReconcileBatchParamsSchema,
    body: ReconcileBatchBodySchema,
    audit: 'PAYOUT_BATCH_UTR_RECONCILED',
    handler: async (ctx) => {
      const result = await reconcileSinglePayoutBatch(ctx.db, {
        tenantId: ctx.auth!.tenantId,
        actorUserId: ctx.auth!.sub,
        actorRole: ctx.auth!.role,
        actorFullName: ctx.auth!.fullName,
        batchId: ctx.params.batchId,
        rawBankUtr: ctx.body.bankUtr,
        confirmTotalPaise: ctx.body.confirmTotalPaise,
      });
      invalidateLedgerAuditSqlLruCache(ctx.auth!.tenantId);
      publishHarbourRealtimeEvent({
        db: ctx.rawDb,
        tenantId: ctx.auth!.tenantId,
        type: 'PAYOUT_RECONCILED',
        targetId: ctx.params.batchId,
        actorName: ctx.auth!.fullName,
        summary: `Payout batch ${ctx.params.batchId} reconciled with UTR`,
      });
      return result;
    },
  }),

  route({
    method: 'POST',
    path: '/api/v1/payout-batches/bulk-reconcile',
    roles: ['ACCOUNTANT', 'HARBOUR_ADMIN'],
    summary: 'Bulk reconcile payout batches from bank UTR CSV',
    tags: ['payouts'],
    idempotent: 'optional',
    audit: 'PAYOUT_BATCH_BULK_UTR_RECONCILED',
    handler: async (ctx) => {
      const result = await executeRobustBulkUtrReconcile(ctx.db, {
        tenantId: ctx.auth!.tenantId,
        actorUserId: ctx.auth!.sub,
        actorRole: ctx.auth!.role,
        actorFullName: ctx.auth!.fullName,
        rawBody: ctx.body as Record<string, unknown>,
        headerIdempotencyKey: ctx.idempotencyKey,
      });
      invalidateLedgerAuditSqlLruCache(ctx.auth!.tenantId);
      return result;
    },
  }),

  route({
    method: 'POST',
    path: '/api/v1/buyers/:buyerId/receipts',
    roles: ['ACCOUNTANT', 'HARBOUR_ADMIN'],
    summary: 'Record buyer settlement receipt and post journal',
    tags: ['payouts'],
    params: BuyerReceiptParamsSchema,
    body: BuyerReceiptBodySchema,
    idempotent: 'required',
    audit: 'BUYER_RECEIPT_RECORDED',
    handler: async (ctx) => {
      const referenceNo = (
        ctx.body.referenceNo ??
        ctx.body.paymentReference ??
        'NODAL-RECEIPT'
      ).trim();

      const result = await recordBuyerReceipt(ctx.db, {
        tenantId: ctx.auth!.tenantId,
        actorUserId: ctx.auth!.sub,
        actorRole: ctx.auth!.role,
        actorFullName: ctx.auth!.fullName,
        buyerId: ctx.params.buyerId,
        amountPaise: BigInt(ctx.body.amountPaise),
        paymentChannel: ctx.body.paymentChannel,
        referenceNo,
        idempotencyKey: ctx.idempotencyKey!,
      });
      invalidateLedgerAuditSqlLruCache(ctx.auth!.tenantId);
      if (!result.idempotentReplay) {
        publishHarbourRealtimeEvent({
          db: ctx.rawDb,
          tenantId: ctx.auth!.tenantId,
          type: 'BUYER_RECEIPT',
          targetId: result.receiptId,
          actorName: ctx.auth!.fullName,
          summary: `Buyer receipt ${result.receiptId} posted for ${ctx.params.buyerId}`,
        });
      }
      return {
        status: result.idempotentReplay ? 200 : 201,
        body: result,
      };
    },
  }),

  route({
    method: 'POST',
    path: '/api/v1/webhooks/bank-nodal',
    roles: 'PUBLIC',
    summary: 'Automated ISO 20022 camt.054 / NEFT / RTGS nodal bank webhook callback',
    tags: ['payouts'],
    idempotent: 'optional',
    handler: async (ctx) => {
      const rawBuf = (ctx.req as unknown as { rawBodyBuffer?: Buffer }).rawBodyBuffer;
      const rawBodyText = rawBuf ? rawBuf.toString('utf8') : JSON.stringify(ctx.body ?? {});
      const signatureHeader = String(
        ctx.req.headers['x-bank-nodal-signature'] ??
          ctx.req.headers['x-harbouros-webhook-signature'] ??
          ''
      );
      const timestampHeader = String(
        ctx.req.headers['x-bank-nodal-timestamp'] ??
          ctx.req.headers['x-harbouros-webhook-timestamp'] ??
          ''
      );
      return handleBankNodalWebhook(ctx.db, {
        rawBodyText,
        rawBody: (ctx.body ?? {}) as Record<string, unknown>,
        signatureHeader,
        timestampHeader,
        idempotencyKeyHeader: ctx.idempotencyKey ?? undefined,
        demoMode: ctx.demoMode,
      });
    },
  }),

  route({
    method: 'POST',
    path: '/api/v1/webhooks/upi-topup',
    roles: 'PUBLIC',
    summary: 'Signed NPCI UPI buyer escrow auto-topup webhook with double-entry ledger credit',
    tags: ['payouts'],
    body: UpiTopupWebhookBodySchema,
    idempotent: 'optional',
    handler: async (ctx) => {
      const signatureHeader = String(
        ctx.req.headers['x-harbouros-webhook-signature'] ?? ''
      );
      const timestampHeader = String(
        ctx.req.headers['x-harbouros-webhook-timestamp'] ?? ''
      );
      return handleUpiEscrowTopupWebhook(ctx.db, {
        payload: {
          eventId: ctx.body.eventId,
          tenantId: ctx.body.tenantId,
          buyerId: ctx.body.buyerId,
          amountPaise: String(ctx.body.amountPaise),
          npciUtr: ctx.body.npciUtr,
          payerVpa: ctx.body.payerVpa,
          timestampSec: ctx.body.timestampSec,
        },
        signatureHeader,
        timestampHeader,
        idempotencyKeyHeader: ctx.idempotencyKey ?? undefined,
      });
    },
  }),

  route({
    method: 'GET',
    path: '/api/v1/trip-settlements',
    roles: ['FISHERMAN_BOAT_OWNER', 'ACCOUNTANT', 'HARBOUR_ADMIN', 'SUPER_ADMIN'],
    summary: 'List persisted boat trip economics & crew Panku settlement records',
    tags: ['payouts'],
    useReadReplica: true,
    handler: async (ctx) => {
      const rows = await listTripSettlements(ctx.db, {
        tenantId: ctx.auth!.tenantId,
        actorRole: ctx.auth!.role,
        actorEntityRefId: ctx.auth!.entityRefId,
      });
      return { items: rows };
    },
  }),

  route({
    method: 'POST',
    path: '/api/v1/trip-settlements',
    roles: ['FISHERMAN_BOAT_OWNER', 'ACCOUNTANT', 'HARBOUR_ADMIN', 'SUPER_ADMIN'],
    summary: 'Persist a boat trip economics & crew Panku split into PostgreSQL',
    tags: ['payouts'],
    body: CreateTripSettlementBodySchema,
    audit: 'TRIP_SETTLEMENT_RECORDED',
    handler: async (ctx) => {
      const saved = await recordTripSettlement(ctx.db, {
        tenantId: ctx.auth!.tenantId,
        actorUserId: ctx.auth!.sub,
        actorRole: ctx.auth!.role,
        actorEntityRefId: ctx.auth!.entityRefId,
        vesselId: ctx.body.vesselId,
        tripDate: ctx.body.tripDate,
        netProceedsPaise: BigInt(String(ctx.body.netProceedsPaise)),
        dieselPaise: BigInt(String(ctx.body.dieselPaise)),
        icePaise: BigInt(String(ctx.body.icePaise)),
        harbourFeesPaise: BigInt(String(ctx.body.harbourFeesPaise)),
        provisionsPaise: BigInt(String(ctx.body.provisionsPaise)),
        boatSharePct: ctx.body.boatSharePct,
        crewCount: ctx.body.crewCount,
        notes: ctx.body.notes,
      });
      return {
        status: 201,
        body: saved,
      };
    },
  }),

  route({
    method: 'GET',
    path: '/api/v1/bonus-escrow-releases',
    roles: ['ACCOUNTANT', 'HARBOUR_ADMIN', 'SUPER_ADMIN'],
    summary: 'List Fisher Bonus Escrow balances, configurable annual schedule, and historical/pending release runs',
    tags: ['payouts'],
    useReadReplica: true,
    handler: async (ctx) =>
      listBonusEscrowReleases(ctx.db, ctx.auth!.tenantId),
  }),

  route({
    method: 'PATCH',
    path: '/api/v1/bonus-escrow-releases/schedule',
    roles: ['HARBOUR_ADMIN', 'SUPER_ADMIN'],
    summary: 'Configure annual Fisher Bonus Escrow release month (1..12) for the tenant harbour',
    tags: ['payouts'],
    body: UpdateBonusScheduleBodySchema,
    audit: 'BONUS_RELEASE_SCHEDULE_UPDATED',
    handler: async (ctx) =>
      updateBonusReleaseSchedule(ctx.db, {
        tenantId: ctx.auth!.tenantId,
        actorUserId: ctx.auth!.sub,
        actorRole: ctx.auth!.role,
        releaseMonth: ctx.body.releaseMonth,
      }),
  }),

  route({
    method: 'POST',
    path: '/api/v1/bonus-escrow-releases',
    roles: ['ACCOUNTANT', 'HARBOUR_ADMIN', 'SUPER_ADMIN'],
    summary: 'Propose a Fisher Bonus Escrow release run (Key 1 of two-person approval) computed from escrow ledger balances',
    tags: ['payouts'],
    body: ProposeBonusReleaseBodySchema,
    audit: 'BONUS_ESCROW_RELEASE_PROPOSED',
    handler: async (ctx) => {
      const result = await proposeBonusEscrowRelease(ctx.db, {
        tenantId: ctx.auth!.tenantId,
        actorUserId: ctx.auth!.sub,
        actorRole: ctx.auth!.role,
        actorFullName: ctx.auth!.fullName,
        releaseLabel: ctx.body?.releaseLabel,
        releaseYear: ctx.body?.releaseYear,
        releaseMonth: ctx.body?.releaseMonth,
      });
      return {
        status: 201,
        body: result,
      };
    },
  }),

  route({
    method: 'POST',
    path: '/api/v1/bonus-escrow-releases/:releaseId/approve',
    roles: ['ACCOUNTANT', 'HARBOUR_ADMIN', 'SUPER_ADMIN'],
    summary: 'Approve Fisher Bonus Escrow release (Key 2 distinct operator), post balanced journals, and create verified payout batch',
    tags: ['payouts'],
    params: BonusReleaseParamsSchema,
    body: ApproveBonusReleaseBodySchema,
    audit: 'BONUS_ESCROW_RELEASE_APPROVED',
    handler: async (ctx) => {
      const tenantId = ctx.auth!.tenantId;
      const result = await approveAndPayBonusEscrowRelease(ctx.db, {
        tenantId,
        actorUserId: ctx.auth!.sub,
        actorRole: ctx.auth!.role,
        actorFullName: ctx.auth!.fullName,
        releaseId: ctx.params.releaseId,
        approvalNote: ctx.body?.approvalNote,
      });
      invalidateLedgerAuditSqlLruCache(tenantId);
      publishHarbourRealtimeEvent({
        db: ctx.rawDb,
        tenantId,
        type: 'PAYOUT_BATCH_CREATED',
        targetId: result.payoutBatchId,
        actorName: ctx.auth!.fullName,
        summary: `Fisher Bonus Escrow release ${result.releaseCode} approved & payout batch ${result.payoutBatchCode} generated`,
      });
      return result;
    },
  }),
];
