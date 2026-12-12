import crypto from 'node:crypto';
import { auditInTx, type DbPort } from '@server/ports/db.ts';
import { AppError } from '@server/platform/errors.ts';
import {
  invalidateLedgerAuditSqlLruCache,
  postJournalInTx,
} from '@server/modules/ledger/index.ts';
import type { BeneficiaryType } from '@shared/domain/bank-account.ts';
import { validateAndNormalizeBankUtr } from '@shared/domain/utr-validation.ts';
import {
  enqueuePayoutReadyOutboxEventsInTx,
  fetchPayoutBatchByRef,
  listPayoutBatchItemsDetailed,
  lockPayoutBatchByRefInTx,
  markPayoutBatchSubmittedInTx,
  resolveOrCreateBankClearingAccountInPayoutsTx,
  updatePayoutBatchItemOutcomeInTx,
  updatePayoutBatchLifecycleInTx,
} from './repo.ts';

export function beneficiaryTypeForAccountKind(kind: string): BeneficiaryType | null {
  switch (kind) {
    case 'FISHERMAN_PAYABLE':
      return 'FISHERMAN';
    case 'AUCTIONEER_PAYABLE':
      return 'AUCTIONEER';
    case 'HMS_FUND':
      return 'HMS';
    case 'COOP_SOCIETY_FUND':
      return 'COOP';
    default:
      return null;
  }
}

export function accountKindsForBeneficiaryTypes(
  types: ReadonlyArray<BeneficiaryType>
): ReadonlyArray<string> {
  const map: Record<BeneficiaryType, string> = {
    FISHERMAN: 'FISHERMAN_PAYABLE',
    AUCTIONEER: 'AUCTIONEER_PAYABLE',
    HMS: 'HMS_FUND',
    COOP: 'COOP_SOCIETY_FUND',
  };
  return [...new Set(types.map((t) => map[t]))];
}

export async function getPayoutBatchItemsView(
  db: DbPort,
  tenantId: string,
  batchRef: string
) {
  const batch = await fetchPayoutBatchByRef(db, tenantId, batchRef, false);
  if (!batch) {
    throw new AppError('NOT_FOUND', `Payout batch "${batchRef}" not found.`, 404);
  }
  const items = await listPayoutBatchItemsDetailed(db, tenantId, batch.batch_id, false);
  return {
    batch: {
      batchId: batch.batch_id,
      batchCode: batch.batch_code,
      beneficiaryKind: batch.beneficiary_kind,
      status: batch.status,
      lifecycleState: batch.lifecycle_state,
      totalAmountPaise: batch.total_amount_paise,
      itemCount: batch.item_count,
      bankUtr: batch.bank_utr,
      submittedAt: batch.submitted_at,
      exportedFormat: batch.exported_format,
      exportedAt: batch.exported_at,
      retryOfBatchId: batch.retry_of_batch_id,
      createdAt: batch.created_at,
    },
    items: items.map((i) => ({
      itemId: i.item_id,
      batchId: i.batch_id,
      beneficiaryType: i.beneficiary_type,
      beneficiaryEntityId: i.beneficiary_entity_id ?? i.fisherman_id,
      bankAccountId: i.bank_account_id,
      accountId: i.account_id,
      amountPaise: i.amount_paise,
      itemStatus: i.item_status,
      itemUtr: i.item_utr,
      failureReason: i.failure_reason,
      compensatingJournalId: i.compensating_journal_id,
      retriedInBatchId: i.retried_in_batch_id,
      reconciledAt: i.reconciled_at,
      holderName: i.holder_name,
      ifscCode: i.ifsc_code,
      accountNumberMasked: i.account_number_masked,
      verificationStatus: i.verification_status,
    })),
  };
}

export async function submitPayoutBatch(
  db: DbPort,
  params: {
    tenantId: string;
    actorUserId: string;
    actorRole: string;
    batchId: string;
  }
) {
  return db.transaction(async (tx) => {
    const batch = await lockPayoutBatchByRefInTx(tx, params.tenantId, params.batchId);
    if (!batch) {
      throw new AppError('NOT_FOUND', `Payout batch "${params.batchId}" not found.`, 404);
    }
    if (batch.lifecycle_state !== 'GENERATED') {
      throw new AppError(
        'CONFLICT',
        `Payout batch "${batch.batch_code}" is in state ${batch.lifecycle_state}; only GENERATED batches can be submitted.`,
        409
      );
    }

    const nowIso = new Date().toISOString();
    await markPayoutBatchSubmittedInTx(
      tx,
      params.tenantId,
      batch.batch_id,
      params.actorUserId,
      nowIso
    );
    await auditInTx(tx, {
      tenantId: params.tenantId,
      actorUserId: params.actorUserId,
      actorRole: params.actorRole,
      actionCode: 'PAYOUT_BATCH_SUBMITTED',
      targetType: 'PAYOUT_BATCH',
      targetId: batch.batch_id,
      details: { batchCode: batch.batch_code, submittedAt: nowIso },
    });

    return {
      batchId: batch.batch_id,
      batchCode: batch.batch_code,
      status: 'SUBMITTED',
      lifecycleState: 'SUBMITTED' as const,
      submittedAt: nowIso,
    };
  });
}

export interface ReconcilePayoutItemInput {
  readonly itemId: string;
  readonly status: 'PAID' | 'FAILED' | 'RETURNED';
  readonly bankUtr?: string | undefined;
  readonly reason?: string | undefined;
}

export async function reconcilePayoutBatchItemsInTx(
  tx: DbPort,
  params: {
    tenantId: string;
    actorUserId: string;
    actorRole: string;
    actorFullName: string;
    batchId: string;
    items: ReadonlyArray<ReconcilePayoutItemInput>;
  }
) {
  if (params.items.length === 0) {
    throw new AppError('VALIDATION_ERROR', 'At least one payout item outcome is required.', 400);
  }

  const batch = await lockPayoutBatchByRefInTx(tx, params.tenantId, params.batchId);
  if (!batch) {
    throw new AppError('NOT_FOUND', `Payout batch "${params.batchId}" not found.`, 404);
  }

  const persistedItems = await listPayoutBatchItemsDetailed(
    tx,
    params.tenantId,
    batch.batch_id,
    true
  );
  const byId = new Map(persistedItems.map((i) => [i.item_id, i]));
  const bankClearingAccountId = await resolveOrCreateBankClearingAccountInPayoutsTx(
    tx,
    params.tenantId
  );
  const nowIso = new Date().toISOString();

  const updatedResults: Array<{
    itemId: string;
    itemStatus: 'PAID' | 'FAILED' | 'RETURNED';
    itemUtr: string | null;
    failureReason: string | null;
    compensatingJournalId: string | null;
  }> = [];

  const paidItemIds: string[] = [];
  let lastValidUtr: string | null = null;

  for (const input of params.items) {
    const existing = byId.get(input.itemId);
    if (!existing) {
      throw new AppError(
        'NOT_FOUND',
        `Payout item "${input.itemId}" not found in batch "${batch.batch_code}".`,
        404
      );
    }
    if (existing.item_status === input.status && existing.reconciled_at) {
      updatedResults.push({
        itemId: existing.item_id,
        itemStatus: existing.item_status as 'PAID' | 'FAILED' | 'RETURNED',
        itemUtr: existing.item_utr,
        failureReason: existing.failure_reason,
        compensatingJournalId: existing.compensating_journal_id,
      });
      continue;
    }
    if (existing.item_status !== 'PENDING') {
      throw new AppError(
        'CONFLICT',
        `Payout item "${existing.item_id}" is already finalized in status ${existing.item_status}.`,
        409
      );
    }

    let normalizedUtr: string | null = null;
    if (input.bankUtr && input.bankUtr.trim()) {
      const check = validateAndNormalizeBankUtr(input.bankUtr);
      if (!check.valid) {
        throw new AppError('VALIDATION_ERROR', `Item ${input.itemId}: ${check.reason}`, 400);
      }
      normalizedUtr = check.normalizedUtr;
      lastValidUtr = normalizedUtr;
    }

    if (input.status === 'PAID') {
      if (!normalizedUtr) {
        throw new AppError(
          'VALIDATION_ERROR',
          `Item ${input.itemId} marked PAID requires a valid bankUtr.`,
          400
        );
      }
      await updatePayoutBatchItemOutcomeInTx(tx, {
        tenantId: params.tenantId,
        itemId: existing.item_id,
        itemStatus: 'PAID',
        itemUtr: normalizedUtr,
        failureReason: null,
        compensatingJournalId: null,
        nowIso,
      });
      paidItemIds.push(existing.item_id);
      updatedResults.push({
        itemId: existing.item_id,
        itemStatus: 'PAID',
        itemUtr: normalizedUtr,
        failureReason: null,
        compensatingJournalId: null,
      });
    } else {
      const reason = input.reason?.trim() || '';
      if (reason.length < 3) {
        throw new AppError(
          'VALIDATION_ERROR',
          `Item ${input.itemId} marked ${input.status} requires a failure/return reason.`,
          400
        );
      }
      const amtPaise = BigInt(existing.amount_paise);
      const compJournalId = `JRN-PAYREV-${crypto.randomUUID()}`;

      await postJournalInTx(tx, {
        tenantId: params.tenantId,
        journalId: compJournalId,
        referenceType: 'PAYOUT_REVERSAL',
        referenceId: existing.item_id,
        description: `Compensating reversal for ${input.status} payout item ${existing.item_id} in ${batch.batch_code}: ${reason}`,
        entries: [
          { accountId: bankClearingAccountId, direction: 'D', amountPaise: amtPaise },
          { accountId: existing.account_id, direction: 'C', amountPaise: amtPaise },
        ],
        createdAtIso: nowIso,
      });

      await updatePayoutBatchItemOutcomeInTx(tx, {
        tenantId: params.tenantId,
        itemId: existing.item_id,
        itemStatus: input.status,
        itemUtr: normalizedUtr,
        failureReason: reason,
        compensatingJournalId: compJournalId,
        nowIso,
      });

      updatedResults.push({
        itemId: existing.item_id,
        itemStatus: input.status,
        itemUtr: normalizedUtr,
        failureReason: reason,
        compensatingJournalId: compJournalId,
      });
    }
  }

  if (paidItemIds.length > 0 && lastValidUtr) {
    await enqueuePayoutReadyOutboxEventsInTx(tx, {
      tenantId: params.tenantId,
      batchId: batch.batch_id,
      batchCode: batch.batch_code,
      bankUtr: lastValidUtr,
      nowIso,
      onlyItemIds: paidItemIds,
    });
  }

  const refreshed = await listPayoutBatchItemsDetailed(tx, params.tenantId, batch.batch_id, false);
  const pendingCount = refreshed.filter((r) => r.item_status === 'PENDING').length;
  const settledCount = refreshed.length - pendingCount;

  let nextLifecycle: 'GENERATED' | 'SUBMITTED' | 'PARTIALLY_RECONCILED' | 'RECONCILED' =
    batch.lifecycle_state as 'GENERATED' | 'SUBMITTED' | 'PARTIALLY_RECONCILED' | 'RECONCILED';
  let nextStatus = batch.status;
  let reconciledAt: string | null = null;

  if (refreshed.length > 0 && pendingCount === 0) {
    nextLifecycle = 'RECONCILED';
    nextStatus = 'RECONCILED_UTR';
    reconciledAt = nowIso;
  } else if (settledCount > 0) {
    nextLifecycle = 'PARTIALLY_RECONCILED';
    nextStatus = 'PARTIALLY_RECONCILED';
  }

  await updatePayoutBatchLifecycleInTx(tx, {
    tenantId: params.tenantId,
    batchId: batch.batch_id,
    status: nextStatus,
    lifecycleState: nextLifecycle,
    bankUtr: lastValidUtr,
    reconciledAt,
  });

  await auditInTx(tx, {
    tenantId: params.tenantId,
    actorUserId: params.actorUserId,
    actorRole: params.actorRole,
    actionCode: 'PAYOUT_BATCH_ITEMS_RECONCILED',
    targetType: 'PAYOUT_BATCH',
    targetId: batch.batch_id,
    details: {
      actorName: params.actorFullName,
      batchCode: batch.batch_code,
      lifecycleState: nextLifecycle,
      updatedCount: updatedResults.length,
      pendingCount,
      items: updatedResults,
    },
  });

  invalidateLedgerAuditSqlLruCache(params.tenantId);

  return {
    batchId: batch.batch_id,
    batchCode: batch.batch_code,
    status: nextStatus,
    lifecycleState: nextLifecycle,
    pendingCount,
    items: updatedResults,
  };
}

export async function reconcilePayoutBatchItems(
  db: DbPort,
  params: {
    tenantId: string;
    actorUserId: string;
    actorRole: string;
    actorFullName: string;
    batchId: string;
    items: ReadonlyArray<ReconcilePayoutItemInput>;
  }
) {
  return db.transaction((tx) => reconcilePayoutBatchItemsInTx(tx, params));
}
