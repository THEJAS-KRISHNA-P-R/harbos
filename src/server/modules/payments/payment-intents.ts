import crypto from 'node:crypto';
import { auditInTx, withPlatform, withTenant, type DbPort } from '@server/ports/db.ts';
import { config } from '@server/config.ts';
import { AppError } from '@server/platform/errors.ts';
import { getPaymentsPort } from '@server/platform/providers.ts';
import {
  invalidateLedgerAuditSqlLruCache,
  postJournalInTx,
} from '@server/modules/ledger/index.ts';
import { publishHarbourRealtimeEvent } from '@server/modules/realtime/index.ts';
import {
  creditBuyerAndFinalizeIntentInTx,
  fetchBuyerForPaymentIntentInTx,
  findPaymentIntentByProviderRefPlatformInTx,
  findWebhookEventInTx,
  insertPaymentIntentInTx,
  insertWebhookEventInTx,
  listPaymentIntentsForBuyer,
  listPendingPaymentIntentsOlderThanPlatformInTx,
  lockPaymentIntentByIdInTx,
  resolveOrCreateBankClearingAccountInPaymentsTx,
  updatePaymentIntentTerminalFailureInTx,
  type PaymentIntentRow,
} from './repo.ts';

export async function createBuyerPaymentIntent(
  db: DbPort,
  params: {
    tenantId: string;
    actorUserId: string;
    actorRole: string;
    actorEntityRefId?: string | null | undefined;
    buyerId: string;
    amountPaise: bigint;
    channel: 'UPI_QR' | 'PAYMENT_LINK' | 'VIRTUAL_ACCOUNT';
    description?: string | undefined;
  }
): Promise<PaymentIntentView> {
  if (params.amountPaise <= 0n) {
    throw new AppError('VALIDATION_ERROR', 'Payment intent amountPaise must be > 0.', 400);
  }
  if (
    params.actorRole === 'WHOLESALE_BUYER' &&
    params.actorEntityRefId &&
    params.actorEntityRefId !== params.buyerId
  ) {
    throw new AppError('FORBIDDEN', 'Buyers may only create escrow top-up intents for their own account.', 403);
  }

  const buyer = await fetchBuyerForPaymentIntentInTx(db, params.tenantId, params.buyerId);
  if (!buyer) {
    throw new AppError('NOT_FOUND', `Buyer "${params.buyerId}" not found.`, 404);
  }

  const intentId = `PI-${crypto.randomUUID()}`;
  const expireByEpochSec = Math.floor(Date.now() / 1000) + 30 * 60;
  const expiresAtIso = new Date(expireByEpochSec * 1000).toISOString();
  const port = getPaymentsPort();

  const providerCreated = await port.createPaymentIntent({
    intentId,
    tenantId: params.tenantId,
    buyerId: buyer.buyer_id,
    buyerName: buyer.buyer_name,
    amountPaise: params.amountPaise,
    channel: params.channel,
    description:
      params.description?.trim() ||
      `HarbourOS Escrow Top-Up for Paddle #${buyer.paddle_no}`,
    expireByEpochSec,
  });

  return db.transaction(async (tx) => {
    const nowIso = new Date().toISOString();
    await insertPaymentIntentInTx(tx, {
      intentId,
      tenantId: params.tenantId,
      buyerId: buyer.buyer_id,
      provider: providerCreated.provider,
      providerReference: providerCreated.providerReference,
      channel: params.channel,
      amountPaise: params.amountPaise.toString(),
      paymentUrl: providerCreated.paymentUrl,
      upiIntentUri: providerCreated.upiIntentUri,
      virtualAccountNumber: providerCreated.virtualAccountNumber,
      virtualAccountIfsc: providerCreated.virtualAccountIfsc,
      expiresAt: expiresAtIso,
      createdByUserId: params.actorUserId,
      nowIso,
    });

    await auditInTx(tx, {
      tenantId: params.tenantId,
      actorUserId: params.actorUserId,
      actorRole: params.actorRole,
      actionCode: 'BUYER_PAYMENT_INTENT_CREATED',
      targetType: 'PAYMENT_INTENT',
      targetId: intentId,
      details: {
        buyerId: buyer.buyer_id,
        provider: providerCreated.provider,
        providerReference: providerCreated.providerReference,
        channel: params.channel,
        amountPaise: params.amountPaise.toString(),
      },
    });

    const saved = await lockPaymentIntentByIdInTx(tx, params.tenantId, intentId);
    return toPaymentIntentView(saved!);
  });
}

export interface PaymentIntentView {
  readonly intentId: string;
  readonly tenantId: string;
  readonly buyerId: string;
  readonly provider: string;
  readonly providerReference: string;
  readonly channel: PaymentIntentRow['channel'];
  readonly amountPaise: string;
  readonly currency: string;
  readonly status: PaymentIntentRow['status'];
  readonly paymentUrl: string | null;
  readonly upiIntentUri: string | null;
  readonly virtualAccountNumber: string | null;
  readonly virtualAccountIfsc: string | null;
  readonly providerPaymentId: string | null;
  readonly providerUtr: string | null;
  readonly receiptId: string | null;
  readonly journalId: string | null;
  readonly failureReason: string | null;
  readonly expiresAt: string | null;
  readonly capturedAt: string | null;
  readonly createdAt: string;
}

export function toPaymentIntentView(row: PaymentIntentRow): PaymentIntentView {
  return {
    intentId: row.intent_id,
    tenantId: row.tenant_id,
    buyerId: row.buyer_id,
    provider: row.provider,
    providerReference: row.provider_reference,
    channel: row.channel,
    amountPaise: row.amount_paise,
    currency: row.currency,
    status: row.status,
    paymentUrl: row.payment_url,
    upiIntentUri: row.upi_intent_uri,
    virtualAccountNumber: row.virtual_account_number,
    virtualAccountIfsc: row.virtual_account_ifsc,
    providerPaymentId: row.provider_payment_id,
    providerUtr: row.provider_utr,
    receiptId: row.receipt_id,
    journalId: row.journal_id,
    failureReason: row.failure_reason,
    expiresAt: row.expires_at,
    capturedAt: row.captured_at,
    createdAt: row.created_at,
  };
}

export async function getBuyerPaymentIntents(
  db: DbPort,
  params: {
    tenantId: string;
    actorRole: string;
    actorEntityRefId?: string | null | undefined;
    buyerId: string;
  }
): Promise<ReadonlyArray<PaymentIntentView>> {
  if (
    params.actorRole === 'WHOLESALE_BUYER' &&
    params.actorEntityRefId &&
    params.actorEntityRefId !== params.buyerId
  ) {
    throw new AppError('FORBIDDEN', 'Buyers may only view their own escrow payment intents.', 403);
  }
  const rows = await listPaymentIntentsForBuyer(db, params.tenantId, params.buyerId);
  return rows.map(toPaymentIntentView);
}

async function applyCapturedPaymentIntentInTenantTx(
  tenantTx: DbPort,
  params: {
    tenantId: string;
    intentId: string;
    provider: string;
    providerEventId: string;
    eventType: string;
    payloadHash: string;
    amountPaise: bigint;
    providerPaymentId: string | null;
    providerUtr: string | null;
  }
): Promise<{
  idempotentReplay: boolean;
  receiptId: string;
  journalId: string;
  buyerId: string;
  newEscrowBalancePaise: string;
  newUnsettledPayablesPaise: string;
}> {
  const existingEvent = await findWebhookEventInTx(
    tenantTx,
    params.tenantId,
    params.provider,
    params.providerEventId
  );
  const intent = await lockPaymentIntentByIdInTx(tenantTx, params.tenantId, params.intentId);
  if (!intent) {
    throw new AppError('NOT_FOUND', `Payment intent "${params.intentId}" not found.`, 404);
  }

  if (existingEvent || intent.status === 'CAPTURED') {
    const buyerNow = await fetchBuyerForPaymentIntentInTx(
      tenantTx,
      params.tenantId,
      intent.buyer_id
    );
    return {
      idempotentReplay: true,
      receiptId: intent.receipt_id ?? '',
      journalId: intent.journal_id ?? '',
      buyerId: intent.buyer_id,
      newEscrowBalancePaise: buyerNow?.escrow_balance_paise ?? '0',
      newUnsettledPayablesPaise: buyerNow?.unsettled_payables_paise ?? '0',
    };
  }

  const expectedAmount = BigInt(intent.amount_paise);
  if (params.amountPaise !== expectedAmount) {
    throw new AppError(
      'AMOUNT_MISMATCH',
      `Captured amount (${params.amountPaise.toString()} paise) does not match payment intent amount (${expectedAmount.toString()} paise).`,
      422
    );
  }

  const buyer = await fetchBuyerForPaymentIntentInTx(
    tenantTx,
    params.tenantId,
    intent.buyer_id,
    true
  );
  if (!buyer) {
    throw new AppError('NOT_FOUND', `Buyer "${intent.buyer_id}" not found.`, 404);
  }

  const currentUnsettled = BigInt(buyer.unsettled_payables_paise);
  const currentEscrow = BigInt(buyer.escrow_balance_paise);
  const appliedToUnsettled =
    params.amountPaise >= currentUnsettled ? currentUnsettled : params.amountPaise;
  const surplusToEscrow = params.amountPaise - appliedToUnsettled;
  const nextUnsettled = currentUnsettled - appliedToUnsettled;
  const nextEscrow = currentEscrow + surplusToEscrow;

  const bankAccountId = await resolveOrCreateBankClearingAccountInPaymentsTx(
    tenantTx,
    params.tenantId
  );
  const receiptId = `PGW-${crypto.randomUUID()}`;
  const journalId = `JRN-${receiptId}`;
  const nowIso = new Date().toISOString();
  const paymentRef =
    params.providerUtr || params.providerPaymentId || intent.provider_reference;

  await postJournalInTx(tenantTx, {
    tenantId: params.tenantId,
    journalId,
    referenceType: 'BUYER_RECEIPT',
    referenceId: receiptId,
    description: `${params.provider} escrow top-up (${paymentRef}) for buyer #${buyer.paddle_no}`,
    entries: [
      { accountId: bankAccountId, direction: 'D', amountPaise: params.amountPaise },
      { accountId: buyer.receivable_account_id, direction: 'C', amountPaise: params.amountPaise },
    ],
    createdAtIso: nowIso,
  });

  await creditBuyerAndFinalizeIntentInTx(tenantTx, {
    tenantId: params.tenantId,
    buyerId: buyer.buyer_id,
    intentId: intent.intent_id,
    newEscrowPaise: nextEscrow.toString(),
    newUnsettledPaise: nextUnsettled.toString(),
    receiptId,
    amountPaise: params.amountPaise.toString(),
    referenceNo: paymentRef,
    idempotencyKey: `PGW:${params.provider}:${params.providerEventId}`,
    journalId,
    providerPaymentId: params.providerPaymentId,
    providerUtr: params.providerUtr,
    nowIso,
  });

  await insertWebhookEventInTx(tenantTx, {
    webhookEventId: `WHK-${crypto.randomUUID()}`,
    tenantId: params.tenantId,
    provider: params.provider,
    providerEventId: params.providerEventId,
    eventType: params.eventType,
    intentId: intent.intent_id,
    payloadHash: params.payloadHash,
    processingStatus: 'PROCESSED',
    nowIso,
  });

  await auditInTx(tenantTx, {
    tenantId: params.tenantId,
    actorUserId: 'SYSTEM-PAYMENTS-WEBHOOK',
    actorRole: 'ACCOUNTANT',
    actionCode: 'BUYER_PAYMENT_INTENT_CAPTURED',
    targetType: 'PAYMENT_INTENT',
    targetId: intent.intent_id,
    details: {
      provider: params.provider,
      providerEventId: params.providerEventId,
      providerReference: intent.provider_reference,
      providerPaymentId: params.providerPaymentId,
      providerUtr: params.providerUtr,
      buyerId: buyer.buyer_id,
      amountPaise: params.amountPaise.toString(),
      appliedToUnsettledPaise: appliedToUnsettled.toString(),
      creditedToEscrowPaise: surplusToEscrow.toString(),
      receiptId,
      journalId,
    },
  });

  invalidateLedgerAuditSqlLruCache(params.tenantId);

  return {
    idempotentReplay: false,
    receiptId,
    journalId,
    buyerId: buyer.buyer_id,
    newEscrowBalancePaise: nextEscrow.toString(),
    newUnsettledPayablesPaise: nextUnsettled.toString(),
  };
}

/**
 * Processes a real Razorpay payment webhook signed with PAYMENTS_WEBHOOK_SECRET.
 * Resolves tenant + buyer strictly server-side via payments.payment_intents.provider_reference.
 */
export async function handleProviderPaymentWebhook(
  platformDb: DbPort,
  rawDb: DbPort,
  params: {
    rawBody: string;
    parsedBody: Record<string, unknown>;
    signatureHeader: string;
  }
) {
  const port = getPaymentsPort();
  const sigCheck = port.verifyWebhookSignature({
    rawBody: params.rawBody,
    signatureHeader: params.signatureHeader,
    webhookSecret: config.PAYMENTS_WEBHOOK_SECRET,
  });
  if (!sigCheck.valid) {
    throw new AppError('WEBHOOK_SIGNATURE_INVALID', sigCheck.reason, 401);
  }

  const event = port.parseWebhookEvent(params.parsedBody);
  if (!event.providerEventId || !event.providerReference) {
    throw new AppError(
      'VALIDATION_ERROR',
      'Payment webhook payload is missing provider event ID or provider reference.',
      400
    );
  }

  const intent = await withPlatform(platformDb, (ptx) =>
    findPaymentIntentByProviderRefPlatformInTx(ptx, event.provider, event.providerReference)
  );
  if (!intent) {
    throw new AppError(
      'NOT_FOUND',
      `No payment intent matched provider reference "${event.providerReference}".`,
      404
    );
  }

  const payloadHash = crypto.createHash('sha256').update(params.rawBody, 'utf8').digest('hex');

  if (event.status === 'CAPTURED') {
    if (event.currency !== 'INR') {
      throw new AppError('CURRENCY_MISMATCH', `Expected INR currency, received ${event.currency}.`, 422);
    }

    const result = await withTenant(rawDb, intent.tenant_id, (tenantTx) =>
      applyCapturedPaymentIntentInTenantTx(tenantTx, {
        tenantId: intent.tenant_id,
        intentId: intent.intent_id,
        provider: event.provider,
        providerEventId: event.providerEventId,
        eventType: event.eventType,
        payloadHash,
        amountPaise: event.amountPaise,
        providerPaymentId: event.providerPaymentId,
        providerUtr: event.utr,
      })
    );

    if (!result.idempotentReplay) {
      publishHarbourRealtimeEvent({
        db: rawDb,
        tenantId: intent.tenant_id,
        type: 'BUYER_RECEIPT',
        targetId: result.receiptId,
        actorName: `${event.provider} Payments`,
        summary: `Escrow top-up captured for buyer ${result.buyerId} (${event.providerReference})`,
      });
    }

    return {
      status: result.idempotentReplay ? 200 : 201,
      body: {
        webhookStatus: 'VERIFIED_AND_CREDITED',
        provider: event.provider,
        providerEventId: event.providerEventId,
        intentId: intent.intent_id,
        idempotentReplay: result.idempotentReplay,
        receiptId: result.receiptId,
        journalId: result.journalId,
        buyerId: result.buyerId,
        amountPaise: intent.amount_paise,
        newEscrowBalancePaise: result.newEscrowBalancePaise,
        newUnsettledPayablesPaise: result.newUnsettledPayablesPaise,
      },
    };
  }

  if (event.status === 'FAILED' || event.status === 'EXPIRED') {
    await withTenant(rawDb, intent.tenant_id, async (tenantTx) => {
      const seen = await findWebhookEventInTx(
        tenantTx,
        intent.tenant_id,
        event.provider,
        event.providerEventId
      );
      if (seen) return;
      const nowIso = new Date().toISOString();
      await updatePaymentIntentTerminalFailureInTx(tenantTx, {
        tenantId: intent.tenant_id,
        intentId: intent.intent_id,
        status: event.status as 'FAILED' | 'EXPIRED',
        failureReason: event.failureReason ?? `Provider reported ${event.status}`,
        nowIso,
      });
      await insertWebhookEventInTx(tenantTx, {
        webhookEventId: `WHK-${crypto.randomUUID()}`,
        tenantId: intent.tenant_id,
        provider: event.provider,
        providerEventId: event.providerEventId,
        eventType: event.eventType,
        intentId: intent.intent_id,
        payloadHash,
        processingStatus: 'PROCESSED',
        nowIso,
      });
    });

    return {
      status: 200,
      body: {
        webhookStatus: `RECORDED_${event.status}`,
        provider: event.provider,
        providerEventId: event.providerEventId,
        intentId: intent.intent_id,
        idempotentReplay: false,
      },
    };
  }

  return {
    status: 200,
    body: {
      webhookStatus: 'IGNORED_EVENT_TYPE',
      provider: event.provider,
      providerEventId: event.providerEventId,
      intentId: intent.intent_id,
    },
  };
}

/**
 * Reconciliation job: polls the payment provider for intents stuck in PENDING,
 * crediting escrow atomically if captured or marking FAILED/EXPIRED if terminal.
 */
export async function reconcileStuckPaymentIntents(
  platformDb: DbPort,
  rawDb: DbPort,
  params?: { olderThanSeconds?: number; limit?: number }
): Promise<{ checked: number; captured: number; failedOrExpired: number; stillPending: number }> {
  const olderThanMs = (params?.olderThanSeconds ?? 120) * 1000;
  const cutoffIso = new Date(Date.now() - olderThanMs).toISOString();
  const pendingIntents = await withPlatform(platformDb, (ptx) =>
    listPendingPaymentIntentsOlderThanPlatformInTx(ptx, cutoffIso, params?.limit ?? 50)
  );

  const port = getPaymentsPort();
  let captured = 0;
  let failedOrExpired = 0;
  let stillPending = 0;

  for (const intent of pendingIntents) {
    const providerStatus = await port.fetchPaymentIntentStatus(intent.provider_reference);
    if (providerStatus.status === 'CAPTURED') {
      const amountToCredit = providerStatus.amountPaise ?? BigInt(intent.amount_paise);
      const res = await withTenant(rawDb, intent.tenant_id, (tenantTx) =>
        applyCapturedPaymentIntentInTenantTx(tenantTx, {
          tenantId: intent.tenant_id,
          intentId: intent.intent_id,
          provider: intent.provider,
          providerEventId: `POLL:${intent.provider}:${intent.provider_reference}`,
          eventType: 'reconcile_poll.captured',
          payloadHash: crypto
            .createHash('sha256')
            .update(`POLL:${intent.intent_id}:${providerStatus.providerPaymentId ?? ''}`)
            .digest('hex'),
          amountPaise: amountToCredit,
          providerPaymentId: providerStatus.providerPaymentId,
          providerUtr: providerStatus.providerUtr,
        })
      );
      if (!res.idempotentReplay) captured += 1;
    } else if (providerStatus.status === 'FAILED' || providerStatus.status === 'EXPIRED') {
      await withTenant(rawDb, intent.tenant_id, (tenantTx) =>
        updatePaymentIntentTerminalFailureInTx(tenantTx, {
          tenantId: intent.tenant_id,
          intentId: intent.intent_id,
          status: providerStatus.status as 'FAILED' | 'EXPIRED',
          failureReason: providerStatus.failureReason ?? `Polled status: ${providerStatus.status}`,
          nowIso: new Date().toISOString(),
        })
      );
      failedOrExpired += 1;
    } else {
      stillPending += 1;
    }
  }

  return {
    checked: pendingIntents.length,
    captured,
    failedOrExpired,
    stillPending,
  };
}
