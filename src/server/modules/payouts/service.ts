import crypto from 'node:crypto';
import { auditInTx, type DbPort } from '@server/ports/db.ts';
import { AppError } from '@server/platform/errors.ts';
import { computeCanonicalRequestHash, executeWithDbIdempotency } from '@server/platform/idempotency.ts';
import { postJournalInTx } from '@server/modules/ledger/index.ts';
import { resolveVerifiedBankAccountForPayoutInTx } from '@server/modules/payments/index.ts';
import type { BeneficiaryType } from '@shared/domain/bank-account.ts';
import { businessDateCompact } from '@shared/domain/business-date.ts';
import type { JournalEntryDraft } from '@shared/domain/ledger-hash.ts';
import { sanitizeBulkReconcilePayload, validateAndNormalizeBankUtr, type SanitizedBulkInvalidItem } from '@shared/domain/utr-validation.ts';
import {
  accountKindsForBeneficiaryTypes,
  beneficiaryTypeForAccountKind,
} from './lifecycle.ts';
import {
  countPayoutBatchesInTx,
  enqueuePayoutReadyOutboxEventsInTx,
  fetchBuyerUnsettledPayablesInTx,
  fetchTenantShortCodeAndTimezoneInTx,
  finalizeBuyerReceiptInTx,
  findBuyerReceiptByIdempotencyInTx,
  findDuplicateBatchUtrInTx,
  insertPayoutBatchItemRowInTx,
  insertPayoutBatchRowInTx,
  lockBuyerForReceiptInTx,
  lockPayableAccountsByKindsInTx,
  lockPayoutBatchByRefInTx,
  resolveOrCreateBankClearingAccountInPayoutsTx,
  updatePayoutBatchReconciledInTx,
} from './repo.ts';

export interface ReconciledBatchSummary {
  batchId: string;
  batchCode: string;
  status: string;
  bankUtr: string;
}

export interface BulkReconcileResult {
  auditId: string;
  timestampIso: string;
  sourceLabel: string;
  reconciledCount: number;
  totalRowsParsed: number;
  invalidOrUnmatchedCount: number;
  duplicatesSkipped: number;
  idempotentReplay: boolean;
  reconciled: ReadonlyArray<ReconciledBatchSummary>;
  invalidItems: ReadonlyArray<SanitizedBulkInvalidItem>;
}

export async function createPayoutBatch(
  db: DbPort,
  params: {
    tenantId: string;
    actorUserId: string;
    actorRole: string;
    actorFullName: string;
    beneficiaryTypes?: ReadonlyArray<BeneficiaryType> | undefined;
  }
) {
  const requestedTypes: ReadonlyArray<BeneficiaryType> =
    params.beneficiaryTypes && params.beneficiaryTypes.length > 0
      ? [...new Set(params.beneficiaryTypes)]
      : ['FISHERMAN'];
  const targetKinds = accountKindsForBeneficiaryTypes(requestedTypes);

  return db.transaction(async (tx) => {
    const bankAccountId = await resolveOrCreateBankClearingAccountInPayoutsTx(tx, params.tenantId);
    const payableRows = await lockPayableAccountsByKindsInTx(tx, params.tenantId, targetKinds);

    if (payableRows.length === 0) {
      throw new AppError(
        'NOTHING_PAYABLE',
        `No positive payable balances available to settle for ${requestedTypes.join(', ')}.`,
        422
      );
    }

    const verifiedPayables: Array<{
      accountId: string;
      beneficiaryType: BeneficiaryType;
      beneficiaryEntityId: string;
      bankAccountId: string;
      amountPaise: bigint;
    }> = [];
    const excludedUnverified: Array<{
      accountId: string;
      beneficiaryType: BeneficiaryType;
      beneficiaryEntityId: string;
      amountPaise: string;
      reason: string;
    }> = [];

    let totalAmountPaise = 0n;
    for (const row of payableRows) {
      const bType = beneficiaryTypeForAccountKind(row.kind);
      if (!bType) continue;
      const entityId = row.owner_entity_id ?? row.account_id;
      const verifiedBank = await resolveVerifiedBankAccountForPayoutInTx(
        tx,
        params.tenantId,
        bType,
        entityId
      );
      if (!verifiedBank) {
        excludedUnverified.push({
          accountId: row.account_id,
          beneficiaryType: bType,
          beneficiaryEntityId: entityId,
          amountPaise: row.balance_paise,
          reason: 'No active VERIFIED beneficiary bank account on file',
        });
        continue;
      }
      const amtPaise = BigInt(row.balance_paise);
      verifiedPayables.push({
        accountId: row.account_id,
        beneficiaryType: bType,
        beneficiaryEntityId: entityId,
        bankAccountId: verifiedBank.bankAccountId,
        amountPaise: amtPaise,
      });
      totalAmountPaise += amtPaise;
    }

    if (verifiedPayables.length === 0 || totalAmountPaise <= 0n) {
      throw new AppError(
        'UNVERIFIED_BENEFICIARIES_ONLY',
        `Cannot generate payout batch: ${excludedUnverified.length} payable beneficiar${excludedUnverified.length === 1 ? 'y lacks' : 'ies lack'} a VERIFIED bank account.`,
        422,
        { excludedUnverified }
      );
    }

    const seqNum = (await countPayoutBatchesInTx(tx, params.tenantId)) + 1;
    const nowIso = new Date().toISOString();
    const tenantMeta = await fetchTenantShortCodeAndTimezoneInTx(tx, params.tenantId);
    const dateStamp = businessDateCompact(nowIso, tenantMeta.timezone);
    const batchId = `BATCH-${crypto.randomUUID()}`;
    const batchCode = `${tenantMeta.shortCode}-PAY-${dateStamp}-${String(seqNum).padStart(2, '0')}`;
    const journalId = `JRN-${batchId}`;
    const beneficiaryKind =
      requestedTypes.length === 1 && requestedTypes[0] === 'FISHERMAN'
        ? 'FISHERMAN_NET_SETTLEMENT'
        : `MULTI_BENEFICIARY_${requestedTypes.join('_')}`;

    await insertPayoutBatchRowInTx(tx, {
      batchId,
      tenantId: params.tenantId,
      batchCode,
      beneficiaryKind,
      totalAmountPaise: totalAmountPaise.toString(),
      itemCount: verifiedPayables.length,
      nowIso,
    });

    const items: Array<{
      itemId: string;
      beneficiaryId: string;
      beneficiaryType: BeneficiaryType;
      bankAccountId: string;
      accountId: string;
      amountPaise: string;
    }> = [];
    const journalEntries: JournalEntryDraft[] = [];

    for (const row of verifiedPayables) {
      const itemId = `PBI-${crypto.randomUUID()}`;
      await insertPayoutBatchItemRowInTx(tx, {
        itemId,
        batchId,
        tenantId: params.tenantId,
        fishermanId: row.beneficiaryType === 'FISHERMAN' ? row.beneficiaryEntityId : null,
        beneficiaryType: row.beneficiaryType,
        beneficiaryEntityId: row.beneficiaryEntityId,
        bankAccountId: row.bankAccountId,
        accountId: row.accountId,
        amountPaise: row.amountPaise.toString(),
      });

      items.push({
        itemId,
        beneficiaryId: row.beneficiaryEntityId,
        beneficiaryType: row.beneficiaryType,
        bankAccountId: row.bankAccountId,
        accountId: row.accountId,
        amountPaise: row.amountPaise.toString(),
      });
      journalEntries.push({ accountId: row.accountId, direction: 'D', amountPaise: row.amountPaise });
    }

    journalEntries.push({ accountId: bankAccountId, direction: 'C', amountPaise: totalAmountPaise });

    await postJournalInTx(tx, {
      tenantId: params.tenantId,
      journalId,
      referenceType: 'PAYOUT_BATCH',
      referenceId: batchId,
      description: `Settlement payout batch ${batchCode} (${items.length} verified beneficiaries: ${requestedTypes.join(',')})`,
      entries: journalEntries,
      createdAtIso: nowIso,
    });

    await auditInTx(tx, {
      tenantId: params.tenantId,
      actorUserId: params.actorUserId,
      actorRole: params.actorRole,
      actionCode: 'PAYOUT_BATCH_GENERATED',
      targetType: 'PAYOUT_BATCH',
      targetId: batchId,
      details: {
        batchCode,
        journalId,
        beneficiaryTypes: requestedTypes,
        totalAmountPaise: totalAmountPaise.toString(),
        itemCount: items.length,
        excludedUnverifiedCount: excludedUnverified.length,
      },
    });

    return {
      batchId,
      batchCode,
      lifecycleState: 'GENERATED' as const,
      beneficiaryTypes: requestedTypes,
      journalId,
      totalAmountPaise: totalAmountPaise.toString(),
      itemCount: items.length,
      items,
      excludedUnverified,
    };
  });
}

export async function recordBuyerReceipt(
  db: DbPort,
  params: {
    tenantId: string;
    actorUserId: string;
    actorRole: string;
    actorFullName: string;
    buyerId: string;
    amountPaise: bigint;
    paymentChannel: 'UPI_ESCROW' | 'NEFT' | 'RTGS' | 'IMPS' | 'NODAL_TRANSFER';
    referenceNo: string;
    idempotencyKey: string;
  }
) {
  if (!params.idempotencyKey.trim()) {
    throw new AppError('VALIDATION_ERROR', 'Idempotency-Key header is required for buyer receipt postings.', 400);
  }
  if (params.amountPaise <= 0n) {
    throw new AppError('VALIDATION_ERROR', 'amountPaise must be > 0', 400);
  }

  return db.transaction(async (tx) => {
    const existing = await findBuyerReceiptByIdempotencyInTx(tx, params.tenantId, params.idempotencyKey.trim());
    if (existing) {
      const unsettled = await fetchBuyerUnsettledPayablesInTx(tx, params.tenantId, existing.buyer_id);
      return {
        receiptId: existing.receipt_id,
        buyerId: existing.buyer_id,
        journalId: existing.journal_id,
        amountPaise: existing.amount_paise,
        unsettledPayablesPaise: unsettled,
        paymentChannel: params.paymentChannel,
        referenceNo: existing.payment_reference,
        idempotentReplay: true,
      };
    }

    const buyer = await lockBuyerForReceiptInTx(tx, params.tenantId, params.buyerId);
    if (!buyer) throw new AppError('NOT_FOUND', `Buyer ${params.buyerId} not found`, 404);

    const currentUnsettled = BigInt(buyer.unsettled_payables_paise);
    if (params.amountPaise > currentUnsettled) {
      throw new AppError(
        'OVERPAYMENT_REJECTED',
        `Receipt amount (${params.amountPaise.toString()} paise) exceeds buyer unsettled payables (${currentUnsettled.toString()} paise).`,
        422
      );
    }

    const bankAccountId = await resolveOrCreateBankClearingAccountInPayoutsTx(tx, params.tenantId);
    const receiptId = `RCPT-${crypto.randomUUID()}`;
    const journalId = `JRN-${receiptId}`;
    const nowIso = new Date().toISOString();

    await postJournalInTx(tx, {
      tenantId: params.tenantId,
      journalId,
      referenceType: 'BUYER_RECEIPT',
      referenceId: receiptId,
      description: `Buyer settlement receipt ${receiptId} from ${buyer.buyer_id} (${params.paymentChannel} ${params.referenceNo})`,
      entries: [
        { accountId: bankAccountId, direction: 'D', amountPaise: params.amountPaise },
        { accountId: buyer.receivable_account_id, direction: 'C', amountPaise: params.amountPaise },
      ],
      createdAtIso: nowIso,
    });

    const newUnsettled = currentUnsettled - params.amountPaise;
    await finalizeBuyerReceiptInTx(tx, {
      tenantId: params.tenantId,
      buyerId: params.buyerId,
      newUnsettledPaise: newUnsettled.toString(),
      receiptId,
      amountPaise: params.amountPaise.toString(),
      referenceNo: params.referenceNo,
      idempotencyKey: params.idempotencyKey.trim(),
      journalId,
      actorUserId: params.actorUserId,
      nowIso,
    });

    await auditInTx(tx, {
      tenantId: params.tenantId,
      actorUserId: params.actorUserId,
      actorRole: params.actorRole,
      actionCode: 'BUYER_RECEIPT_RECORDED',
      targetType: 'BUYER_RECEIPT',
      targetId: receiptId,
      details: {
        buyerId: params.buyerId,
        amountPaise: params.amountPaise.toString(),
        unsettledPayablesPaise: newUnsettled.toString(),
        paymentChannel: params.paymentChannel,
        referenceNo: params.referenceNo,
        journalId,
      },
    });

    return {
      receiptId,
      buyerId: params.buyerId,
      journalId,
      amountPaise: params.amountPaise.toString(),
      unsettledPayablesPaise: newUnsettled.toString(),
      paymentChannel: params.paymentChannel,
      referenceNo: params.referenceNo,
      idempotentReplay: false,
    };
  });
}

export async function reconcileSinglePayoutBatch(
  db: DbPort,
  params: {
    tenantId: string;
    actorUserId: string;
    actorRole: string;
    actorFullName: string;
    batchId: string;
    rawBankUtr: unknown;
    confirmTotalPaise?: unknown;
  }
): Promise<ReconciledBatchSummary> {
  const batchRef = params.batchId.trim();
  if (!batchRef) throw new AppError('VALIDATION_ERROR', 'Payout batch ID is required', 400);

  const utrCheck = validateAndNormalizeBankUtr(params.rawBankUtr);
  if (!utrCheck.valid) throw new AppError('VALIDATION_ERROR', utrCheck.reason, 400);

  return db.transaction(async (tx) => {
    const batch = await lockPayoutBatchByRefInTx(tx, params.tenantId, batchRef);
    if (!batch) throw new AppError('NOT_FOUND', `Payout batch "${batchRef}" not found for tenant`, 404);
    if (batch.status !== 'GENERATED_CSV' && batch.status !== 'GENERATED' && batch.status !== 'SUBMITTED') {
      throw new AppError('CONFLICT', `Payout batch "${batch.batch_code}" is already in status ${batch.status}`, 409);
    }

    if (params.confirmTotalPaise !== undefined && params.confirmTotalPaise !== null) {
      let confirmedPaise: bigint;
      try {
        confirmedPaise = BigInt(String(params.confirmTotalPaise).trim());
      } catch {
        throw new AppError('VALIDATION_ERROR', 'confirmTotalPaise must be an integer paise string', 400);
      }
      if (confirmedPaise !== BigInt(batch.total_amount_paise)) {
        throw new AppError(
          'AMOUNT_MISMATCH',
          `confirmTotalPaise (${confirmedPaise.toString()}) does not match batch total (${batch.total_amount_paise}).`,
          422
        );
      }
    }

    const dupUtr = await findDuplicateBatchUtrInTx(tx, params.tenantId, utrCheck.normalizedUtr, batch.batch_id);
    if (dupUtr) {
      throw new AppError(
        'DUPLICATE_BANK_UTR',
        `Bank UTR "${utrCheck.normalizedUtr}" is already assigned to another payout batch in this harbour.`,
        409
      );
    }

    const nowIso = new Date().toISOString();
    const row = await updatePayoutBatchReconciledInTx(tx, {
      tenantId: params.tenantId,
      batchRef: batch.batch_id,
      byExactId: true,
      bankUtr: utrCheck.normalizedUtr,
      nowIso,
    });

    await enqueuePayoutReadyOutboxEventsInTx(tx, {
      tenantId: params.tenantId,
      batchId: batch.batch_id,
      batchCode: batch.batch_code,
      bankUtr: utrCheck.normalizedUtr,
      nowIso,
    });

    await auditInTx(tx, {
      tenantId: params.tenantId,
      actorUserId: params.actorUserId,
      actorRole: params.actorRole,
      actionCode: 'PAYOUT_BATCH_UTR_RECONCILED',
      targetType: 'PAYOUT_BATCH',
      targetId: row!.batch_id,
      details: { actorName: params.actorFullName, batchCode: row!.batch_code, bankUtr: row!.bank_utr },
    });

    return { batchId: row!.batch_id, batchCode: row!.batch_code, status: row!.status, bankUtr: row!.bank_utr };
  });
}

export async function executeRobustBulkUtrReconcile(
  db: DbPort,
  params: {
    tenantId: string;
    actorUserId: string;
    actorRole: string;
    actorFullName: string;
    rawBody: Record<string, unknown> | null | undefined;
    headerIdempotencyKey?: string | null;
  }
): Promise<BulkReconcileResult> {
  const sanitized = sanitizeBulkReconcilePayload(params.rawBody, params.headerIdempotencyKey);
  if (sanitized.validItems.length === 0 && sanitized.rejectedItems.length === 0 && sanitized.clientInvalidItems.length === 0) {
    throw new AppError('VALIDATION_ERROR', 'At least one mapped payout batch UTR row is required', 400);
  }

  const runCoreWork = async (tx: DbPort): Promise<BulkReconcileResult> => {
    const nowIso = new Date().toISOString();
    const reconciled: ReconciledBatchSummary[] = [];
    const invalidItems: SanitizedBulkInvalidItem[] = [...sanitized.clientInvalidItems, ...sanitized.rejectedItems];

    for (const item of sanitized.validItems) {
      const row = await updatePayoutBatchReconciledInTx(tx, {
        tenantId: params.tenantId,
        batchRef: item.batchId,
        byExactId: false,
        bankUtr: item.bankUtr,
        nowIso,
      });

      if (row) {
        reconciled.push({ batchId: row.batch_id, batchCode: row.batch_code, status: row.status, bankUtr: row.bank_utr });
      } else {
        invalidItems.push({
          batchCode: item.batchId,
          batchId: null,
          bankUtr: item.bankUtr,
          status: 'UNMATCHED_BATCH',
          reason: `No payout batch matched "${item.batchId}" in tenant ledger`,
        });
      }
    }

    if (reconciled.length === 0) {
      throw new AppError('VALIDATION_ERROR', invalidItems[0]?.reason ?? 'No matching payout batches were found to reconcile', 422);
    }

    const invalidOrUnmatchedCount = Math.max(invalidItems.length, Number(params.rawBody?.invalidOrUnmatchedCount ?? 0));
    const totalRowsParsed = Math.max(reconciled.length + invalidOrUnmatchedCount, sanitized.totalRowsParsed);

    const auditId = await auditInTx(tx, {
      tenantId: params.tenantId,
      actorUserId: params.actorUserId,
      actorRole: params.actorRole,
      actionCode: 'PAYOUT_BATCH_BULK_UTR_RECONCILED',
      targetType: 'PAYOUT_BATCH',
      targetId: `BULK-${reconciled.length}-BATCHES`,
      details: {
        actorName: params.actorFullName,
        sourceLabel: sanitized.sourceLabel,
        reconciledCount: reconciled.length,
        totalRowsParsed,
        invalidOrUnmatchedCount,
        duplicatesSkipped: sanitized.duplicatesSkipped,
        reconciled,
        invalidItems,
      },
    });

    return {
      auditId,
      timestampIso: new Date().toISOString(),
      sourceLabel: sanitized.sourceLabel,
      reconciledCount: reconciled.length,
      totalRowsParsed,
      invalidOrUnmatchedCount,
      duplicatesSkipped: sanitized.duplicatesSkipped,
      idempotentReplay: false,
      reconciled,
      invalidItems,
    } satisfies BulkReconcileResult;
  };

  return db.transaction(async (tx) => {
    if (sanitized.idempotencyKey) {
      const reqHash = computeCanonicalRequestHash({ validItems: sanitized.validItems, rejectedItems: sanitized.rejectedItems });
      const idemRes = await executeWithDbIdempotency<BulkReconcileResult & Record<string, unknown>>(
        tx,
        { tenantId: params.tenantId, scope: 'BULK_UTR_RECONCILE', key: sanitized.idempotencyKey, requestHash: reqHash },
        async () => ({ status: 200, body: (await runCoreWork(tx)) as BulkReconcileResult & Record<string, unknown> })
      );
      return idemRes.body;
    }
    return runCoreWork(tx);
  });
}
