import { route } from '@server/platform/http-route.ts';
import { invalidateLedgerAuditSqlLruCache } from '@server/modules/ledger/index.ts';
import { publishHarbourRealtimeEvent } from '@server/modules/realtime/index.ts';
import {
  BuyerReceiptBodySchema,
  BuyerReceiptParamsSchema,
  CreateTripSettlementBodySchema,
  ReconcileBatchBodySchema,
  ReconcileBatchParamsSchema,
  UpiTopupWebhookBodySchema,
} from './schemas.ts';
import {
  createPayoutBatch,
  executeRobustBulkUtrReconcile,
  handleBankNodalWebhook,
  reconcileSinglePayoutBatch,
  recordBuyerReceipt,
} from './service.ts';
import {
  handleUpiEscrowTopupWebhook,
  listTripSettlements,
  recordTripSettlement,
} from './upi-topup.ts';

export const payoutsRoutes = [
  route({
    method: 'POST',
    path: '/api/v1/payout-batches',
    roles: ['ACCOUNTANT', 'HARBOUR_ADMIN', 'SUPER_ADMIN'],
    summary: 'Generate atomic fisherman net settlement payout batch',
    tags: ['payouts'],
    audit: 'PAYOUT_BATCH_GENERATED',
    handler: async (ctx) => {
      const tenantId = ctx.auth!.tenantId;
      const result = await createPayoutBatch(ctx.db, {
        tenantId,
        actorUserId: ctx.auth!.sub,
        actorRole: ctx.auth!.role,
        actorFullName: ctx.auth!.fullName,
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
    summary: 'Automated ISO 20022 / NEFT / RTGS nodal bank webhook callback',
    tags: ['payouts'],
    idempotent: 'optional',
    handler: async (ctx) => {
      const signatureHeader = String(
        ctx.req.headers['x-harbouros-webhook-signature'] ?? ''
      );
      const timestampHeader = String(
        ctx.req.headers['x-harbouros-webhook-timestamp'] ?? ''
      );
      const result = await handleBankNodalWebhook(ctx.db, {
        rawBody: (ctx.body ?? {}) as Record<string, unknown>,
        signatureHeader,
        timestampHeader,
        idempotencyKeyHeader: ctx.idempotencyKey ?? undefined,
      });
      return result;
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
];
