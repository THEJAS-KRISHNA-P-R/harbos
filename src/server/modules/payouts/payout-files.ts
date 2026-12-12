import crypto from 'node:crypto';
import { auditInTx, type DbPort } from '@server/ports/db.ts';
import { AppError } from '@server/platform/errors.ts';
import {
  invalidateLedgerAuditSqlLruCache,
  postJournalInTx,
} from '@server/modules/ledger/index.ts';
import {
  decryptVerifiedBankAccountByIdInTx,
  resolveVerifiedBankAccountForPayoutInTx,
} from '@server/modules/payments/index.ts';
import type { BeneficiaryType } from '@shared/domain/bank-account.ts';
import type { JournalEntryDraft } from '@shared/domain/ledger-hash.ts';
import {
  formatVerifiedPayoutFile,
  type BankPayoutFormat,
  type VerifiedPayoutFileItem,
} from '@shared/domain/payout-file.ts';
import { businessDateCompact } from '@shared/domain/business-date.ts';
import {
  countPayoutBatchesInTx,
  fetchPayoutBatchByRef,
  fetchTenantShortCodeAndTimezoneInTx,
  insertPayoutBatchItemRowInTx,
  insertPayoutBatchRowInTx,
  listPayoutBatchItemsDetailed,
  lockPayoutBatchByRefInTx,
  lockSpecificAccountInTx,
  markFailedItemsRetriedInTx,
  markPayoutBatchExportedInTx,
  resolveOrCreateBankClearingAccountInPayoutsTx,
} from './repo.ts';

/**
 * Generates a strict server-side bank payout file from persisted payout_batch_items
 * joined to decrypted VERIFIED beneficiary_bank_accounts. Verifies exact paise sum
 * equality against the batch total; never injects fake/placeholder bank accounts.
 */
export async function generateServerPayoutBatchFile(
  db: DbPort,
  params: {
    tenantId: string;
    actorUserId: string;
    actorRole: string;
    batchId: string;
    format: BankPayoutFormat;
  }
) {
  return db.transaction(async (tx) => {
    const batch = await fetchPayoutBatchByRef(tx, params.tenantId, params.batchId, false);
    if (!batch) {
      throw new AppError('NOT_FOUND', `Payout batch "${params.batchId}" not found.`, 404);
    }
    const items = await listPayoutBatchItemsDetailed(tx, params.tenantId, batch.batch_id, false);
    if (items.length === 0) {
      throw new AppError(
        'EMPTY_PAYOUT_BATCH',
        `Payout batch "${batch.batch_code}" has no persisted payout items to export.`,
        422
      );
    }

    const { shortCode: tenantShortCode, timezone: tenantTimezone } =
      await fetchTenantShortCodeAndTimezoneInTx(tx, params.tenantId);
    const fileItems: VerifiedPayoutFileItem[] = [];

    for (const item of items) {
      const entityId = item.beneficiary_entity_id ?? item.fisherman_id ?? '';
      const decrypted = item.bank_account_id
        ? await decryptVerifiedBankAccountByIdInTx(tx, params.tenantId, item.bank_account_id)
        : await resolveVerifiedBankAccountForPayoutInTx(
            tx,
            params.tenantId,
            item.beneficiary_type,
            entityId
          );

      if (!decrypted) {
        throw new AppError(
          'UNVERIFIED_BENEFICIARY_BANK_ACCOUNT',
          `Cannot generate payout file: beneficiary ${item.beneficiary_type}:${entityId} (item ${item.item_id}) does not have an active VERIFIED bank account.`,
          422
        );
      }

      fileItems.push({
        itemId: item.item_id,
        beneficiaryType: item.beneficiary_type,
        beneficiaryId: entityId,
        beneficiaryName: decrypted.holderName,
        ifscCode: decrypted.ifscCode,
        bankAccountNo: decrypted.accountNumberPlaintext,
        amountPaise: String(item.amount_paise),
      });
    }

    const nowIso = new Date().toISOString();
    let file;
    try {
      file = formatVerifiedPayoutFile(params.format, {
        batchCode: batch.batch_code,
        harbourName: tenantShortCode,
        totalAmountPaise: String(batch.total_amount_paise),
        createdAtIso: batch.created_at || nowIso,
        tenantTimezone,
        nodalAccountRef: tenantShortCode,
        items: fileItems,
      });
    } catch (err) {
      throw new AppError(
        'PAYOUT_FILE_INTEGRITY_ERROR',
        err instanceof Error ? err.message : 'Payout file total/integrity check failed.',
        422
      );
    }

    await markPayoutBatchExportedInTx(tx, params.tenantId, batch.batch_id, params.format, nowIso);
    await auditInTx(tx, {
      tenantId: params.tenantId,
      actorUserId: params.actorUserId,
      actorRole: params.actorRole,
      actionCode: 'PAYOUT_FILE_EXPORTED',
      targetType: 'PAYOUT_BATCH',
      targetId: batch.batch_id,
      details: {
        batchCode: batch.batch_code,
        format: params.format,
        filename: file.filename,
        rowCount: file.rowCount,
        totalAmountPaise: file.totalAmountPaise,
      },
    });

    return file;
  });
}

/**
 * Creates a brand-new payout batch retrying all unretried FAILED/RETURNED items
 * from an existing batch, debiting the restored beneficiary payable accounts
 * through a balanced hash-chained journal.
 */
export async function retryFailedPayoutBatchItems(
  db: DbPort,
  params: {
    tenantId: string;
    actorUserId: string;
    actorRole: string;
    actorFullName: string;
    sourceBatchId: string;
  }
) {
  return db.transaction(async (tx) => {
    const sourceBatch = await lockPayoutBatchByRefInTx(tx, params.tenantId, params.sourceBatchId);
    if (!sourceBatch) {
      throw new AppError('NOT_FOUND', `Payout batch "${params.sourceBatchId}" not found.`, 404);
    }

    const allItems = await listPayoutBatchItemsDetailed(
      tx,
      params.tenantId,
      sourceBatch.batch_id,
      true
    );
    const retryable = allItems.filter(
      (i) =>
        (i.item_status === 'FAILED' || i.item_status === 'RETURNED') &&
        !i.retried_in_batch_id
    );
    if (retryable.length === 0) {
      throw new AppError(
        'NO_RETRYABLE_ITEMS',
        `Payout batch "${sourceBatch.batch_code}" has no unretried FAILED or RETURNED items.`,
        422
      );
    }

    const bankClearingAccountId = await resolveOrCreateBankClearingAccountInPayoutsTx(
      tx,
      params.tenantId
    );
    const resolvedItems: Array<{
      sourceItemId: string;
      accountId: string;
      beneficiaryType: BeneficiaryType;
      beneficiaryEntityId: string;
      bankAccountId: string;
      amountPaise: bigint;
    }> = [];

    let totalAmountPaise = 0n;
    for (const item of retryable) {
      const entityId = item.beneficiary_entity_id ?? item.fisherman_id ?? '';
      const verifiedBank = await resolveVerifiedBankAccountForPayoutInTx(
        tx,
        params.tenantId,
        item.beneficiary_type,
        entityId
      );
      if (!verifiedBank) {
        throw new AppError(
          'UNVERIFIED_BENEFICIARY_BANK_ACCOUNT',
          `Cannot retry item ${item.item_id}: beneficiary ${item.beneficiary_type}:${entityId} does not have an active VERIFIED bank account.`,
          422
        );
      }

      const acct = await lockSpecificAccountInTx(tx, params.tenantId, item.account_id);
      const retryAmt = BigInt(item.amount_paise);
      if (!acct || BigInt(acct.balance_paise) < retryAmt) {
        throw new AppError(
          'INSUFFICIENT_PAYABLE_BALANCE',
          `Account ${item.account_id} balance (${acct?.balance_paise ?? '0'}) is lower than retry amount (${retryAmt.toString()}).`,
          422
        );
      }

      resolvedItems.push({
        sourceItemId: item.item_id,
        accountId: item.account_id,
        beneficiaryType: item.beneficiary_type,
        beneficiaryEntityId: entityId,
        bankAccountId: verifiedBank.bankAccountId,
        amountPaise: retryAmt,
      });
      totalAmountPaise += retryAmt;
    }

    const seqNum = (await countPayoutBatchesInTx(tx, params.tenantId)) + 1;
    const nowIso = new Date().toISOString();
    const tenantMeta = await fetchTenantShortCodeAndTimezoneInTx(tx, params.tenantId);
    const dateStamp = businessDateCompact(nowIso, tenantMeta.timezone);
    const newBatchId = `BATCH-${crypto.randomUUID()}`;
    const newBatchCode = `${tenantMeta.shortCode}-PAY-${dateStamp}-${String(seqNum).padStart(2, '0')}`;
    const journalId = `JRN-${newBatchId}`;

    await insertPayoutBatchRowInTx(tx, {
      batchId: newBatchId,
      tenantId: params.tenantId,
      batchCode: newBatchCode,
      beneficiaryKind: sourceBatch.beneficiary_kind,
      totalAmountPaise: totalAmountPaise.toString(),
      itemCount: resolvedItems.length,
      retryOfBatchId: sourceBatch.batch_id,
      nowIso,
    });

    const journalEntries: JournalEntryDraft[] = [];
    const createdItems: Array<{
      itemId: string;
      sourceItemId: string;
      beneficiaryType: BeneficiaryType;
      beneficiaryEntityId: string;
      bankAccountId: string;
      accountId: string;
      amountPaise: string;
    }> = [];

    for (const r of resolvedItems) {
      const newItemId = `PBI-${crypto.randomUUID()}`;
      await insertPayoutBatchItemRowInTx(tx, {
        itemId: newItemId,
        batchId: newBatchId,
        tenantId: params.tenantId,
        fishermanId: r.beneficiaryType === 'FISHERMAN' ? r.beneficiaryEntityId : null,
        beneficiaryType: r.beneficiaryType,
        beneficiaryEntityId: r.beneficiaryEntityId,
        bankAccountId: r.bankAccountId,
        accountId: r.accountId,
        amountPaise: r.amountPaise.toString(),
      });
      journalEntries.push({ accountId: r.accountId, direction: 'D', amountPaise: r.amountPaise });
      createdItems.push({
        itemId: newItemId,
        sourceItemId: r.sourceItemId,
        beneficiaryType: r.beneficiaryType,
        beneficiaryEntityId: r.beneficiaryEntityId,
        bankAccountId: r.bankAccountId,
        accountId: r.accountId,
        amountPaise: r.amountPaise.toString(),
      });
    }

    journalEntries.push({
      accountId: bankClearingAccountId,
      direction: 'C',
      amountPaise: totalAmountPaise,
    });

    await postJournalInTx(tx, {
      tenantId: params.tenantId,
      journalId,
      referenceType: 'PAYOUT_BATCH',
      referenceId: newBatchId,
      description: `Retry payout batch ${newBatchCode} for failed items from ${sourceBatch.batch_code} (${createdItems.length} beneficiaries)`,
      entries: journalEntries,
      createdAtIso: nowIso,
    });

    await markFailedItemsRetriedInTx(
      tx,
      params.tenantId,
      resolvedItems.map((r) => r.sourceItemId),
      newBatchId
    );

    await auditInTx(tx, {
      tenantId: params.tenantId,
      actorUserId: params.actorUserId,
      actorRole: params.actorRole,
      actionCode: 'PAYOUT_BATCH_RETRY_GENERATED',
      targetType: 'PAYOUT_BATCH',
      targetId: newBatchId,
      details: {
        actorName: params.actorFullName,
        sourceBatchId: sourceBatch.batch_id,
        sourceBatchCode: sourceBatch.batch_code,
        newBatchCode,
        journalId,
        totalAmountPaise: totalAmountPaise.toString(),
        itemCount: createdItems.length,
      },
    });

    invalidateLedgerAuditSqlLruCache(params.tenantId);

    return {
      batchId: newBatchId,
      batchCode: newBatchCode,
      retryOfBatchId: sourceBatch.batch_id,
      lifecycleState: 'GENERATED' as const,
      journalId,
      totalAmountPaise: totalAmountPaise.toString(),
      itemCount: createdItems.length,
      items: createdItems,
    };
  });
}
