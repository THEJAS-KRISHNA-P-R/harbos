import crypto from 'node:crypto';
import { auditInTx, type DbPort } from '@server/ports/db.ts';
import { AppError } from '@server/platform/errors.ts';
import { postJournalInTx } from '@server/modules/ledger/index.ts';
import { resolveVerifiedBankAccountForPayoutInTx } from '@server/modules/payments/index.ts';
import {
  businessDate,
  businessDateCompact,
} from '@shared/domain/business-date.ts';
import type { JournalEntryDraft } from '@shared/domain/ledger-hash.ts';
import {
  countBonusReleaseRunsInTx,
  fetchBonusReleaseItemsByRunIds,
  fetchTenantBonusSchedule,
  findPendingBonusReleaseRunInTx,
  insertBonusReleaseItemInTx,
  insertBonusReleaseRunInTx,
  listBonusEscrowBalancesForTenant,
  listBonusReleaseRunsForTenant,
  lockAccountsByIdsInTx,
  lockBonusReleaseRunInTx,
  markBonusReleaseApprovedInTx,
  updateTenantBonusReleaseMonthInTx,
} from '@server/modules/bonus-escrow/index.ts';
import {
  countPayoutBatchesInTx,
  insertPayoutBatchItemRowInTx,
  insertPayoutBatchRowInTx,
  resolveOrCreateBankClearingAccountInPayoutsTx,
} from './repo.ts';

export async function listBonusEscrowReleases(db: DbPort, tenantId: string) {
  const [schedule, balances, runs] = await Promise.all([
    fetchTenantBonusSchedule(db, tenantId),
    listBonusEscrowBalancesForTenant(db, tenantId, false),
    listBonusReleaseRunsForTenant(db, tenantId),
  ]);

  const items = await fetchBonusReleaseItemsByRunIds(
    db,
    tenantId,
    runs.map((r) => r.release_id)
  );
  const itemsByRun = new Map<string, typeof items>();
  for (const item of items) {
    const arr = itemsByRun.get(item.release_id) ?? [];
    itemsByRun.set(item.release_id, [...arr, item]);
  }

  let totalEscrowPaise = 0n;
  for (const b of balances) {
    totalEscrowPaise += BigInt(b.balance_paise);
  }

  return {
    schedule: {
      releaseMonth: schedule.releaseMonth,
      timezone: schedule.timezone,
    },
    eligibleSummary: {
      fishermanCount: balances.length,
      totalEscrowPaise: totalEscrowPaise.toString(),
    },
    eligibleFishermen: balances.map((b) => ({
      fishermanId: b.fisherman_id,
      fullName: b.full_name,
      welfareBoardNo: b.welfare_board_no,
      bonusEscrowAccountId: b.bonus_escrow_account_id,
      payableAccountId: b.payable_account_id,
      balancePaise: b.balance_paise,
    })),
    runs: runs.map((r) => ({
      releaseId: r.release_id,
      releaseCode: r.release_code,
      releaseLabel: r.release_label,
      releaseYear: r.release_year,
      releaseMonth: r.release_month,
      businessDate: r.business_date,
      status: r.status,
      totalAmountPaise: r.total_amount_paise,
      fishermanCount: r.fisherman_count,
      requestedByUserId: r.requested_by_user_id,
      requestedByName: r.requested_by_name,
      requestedAt: r.requested_at,
      approvedByUserId: r.approved_by_user_id,
      approvedByName: r.approved_by_name,
      approvedAt: r.approved_at,
      approvalNote: r.approval_note,
      journalId: r.journal_id,
      payoutBatchId: r.payout_batch_id,
      payoutBatchCode: r.payout_batch_code,
      payoutBatchStatus: r.payout_batch_status,
      items: (itemsByRun.get(r.release_id) ?? []).map((i) => ({
        itemId: i.item_id,
        fishermanId: i.fisherman_id,
        fishermanName: i.fisherman_name,
        welfareBoardNo: i.welfare_board_no,
        amountPaise: i.amount_paise,
      })),
    })),
  };
}

export async function updateBonusReleaseSchedule(
  db: DbPort,
  params: {
    tenantId: string;
    actorUserId: string;
    actorRole: string;
    releaseMonth: number;
  }
) {
  return db.transaction(async (tx) => {
    const prev = await fetchTenantBonusSchedule(tx, params.tenantId);
    await updateTenantBonusReleaseMonthInTx(
      tx,
      params.tenantId,
      params.releaseMonth
    );
    await auditInTx(tx, {
      tenantId: params.tenantId,
      actorUserId: params.actorUserId,
      actorRole: params.actorRole,
      actionCode: 'BONUS_RELEASE_SCHEDULE_UPDATED',
      targetType: 'TENANT',
      targetId: params.tenantId,
      details: {
        previousReleaseMonth: prev.releaseMonth,
        releaseMonth: params.releaseMonth,
      },
    });
    return {
      tenantId: params.tenantId,
      releaseMonth: params.releaseMonth,
      timezone: prev.timezone,
    };
  });
}

export async function proposeBonusEscrowRelease(
  db: DbPort,
  params: {
    tenantId: string;
    actorUserId: string;
    actorRole: string;
    actorFullName: string;
    releaseLabel?: string | undefined;
    releaseYear?: number | undefined;
    releaseMonth?: number | undefined;
  }
) {
  return db.transaction(async (tx) => {
    const pending = await findPendingBonusReleaseRunInTx(tx, params.tenantId);
    if (pending) {
      throw new AppError(
        'BONUS_RELEASE_ALREADY_PENDING',
        `Bonus release ${pending.release_code} is already awaiting second-operator approval.`,
        409
      );
    }

    const schedule = await fetchTenantBonusSchedule(tx, params.tenantId);
    const nowIso = new Date().toISOString();
    const businessDateStr = businessDate(nowIso, schedule.timezone);
    const releaseYear = params.releaseYear ?? Number(businessDateStr.slice(0, 4));
    const releaseMonth = params.releaseMonth ?? schedule.releaseMonth;
    const releaseLabel =
      params.releaseLabel?.trim() ||
      `Annual Fisher Bonus Escrow Release (${releaseYear}-${String(releaseMonth).padStart(2, '0')})`;

    const balances = await listBonusEscrowBalancesForTenant(
      tx,
      params.tenantId,
      true
    );
    if (balances.length === 0) {
      throw new AppError(
        'NO_BONUS_ESCROW_BALANCE',
        'No fishermen have a positive bonus escrow balance available for release.',
        422
      );
    }

    const eligible: Array<{
      fishermanId: string;
      fullName: string;
      welfareBoardNo: string;
      bonusEscrowAccountId: string;
      payableAccountId: string;
      amountPaise: bigint;
    }> = [];
    const excludedUnverified: Array<{
      fishermanId: string;
      fullName: string;
      amountPaise: string;
      reason: string;
    }> = [];

    let totalAmountPaise = 0n;
    for (const row of balances) {
      const verifiedBank = await resolveVerifiedBankAccountForPayoutInTx(
        tx,
        params.tenantId,
        'FISHERMAN',
        row.fisherman_id
      );
      if (!verifiedBank) {
        excludedUnverified.push({
          fishermanId: row.fisherman_id,
          fullName: row.full_name,
          amountPaise: row.balance_paise,
          reason: 'No active VERIFIED beneficiary bank account on file',
        });
        continue;
      }
      const amt = BigInt(row.balance_paise);
      if (amt <= 0n) continue;
      eligible.push({
        fishermanId: row.fisherman_id,
        fullName: row.full_name,
        welfareBoardNo: row.welfare_board_no,
        bonusEscrowAccountId: row.bonus_escrow_account_id,
        payableAccountId: row.payable_account_id,
        amountPaise: amt,
      });
      totalAmountPaise += amt;
    }

    if (eligible.length === 0 || totalAmountPaise <= 0n) {
      throw new AppError(
        'UNVERIFIED_BENEFICIARIES_ONLY',
        `Cannot propose bonus escrow release: ${excludedUnverified.length} eligible fisher(s) lack a VERIFIED bank account.`,
        422,
        { excludedUnverified }
      );
    }

    const seq = (await countBonusReleaseRunsInTx(tx, params.tenantId, releaseYear)) + 1;
    const releaseId = `BON-${crypto.randomUUID()}`;
    const releaseCode = `${schedule.shortCode}-BON-${releaseYear}-${String(seq).padStart(2, '0')}`;

    await insertBonusReleaseRunInTx(tx, {
      releaseId,
      tenantId: params.tenantId,
      releaseCode,
      releaseLabel,
      releaseYear,
      releaseMonth,
      businessDate: businessDateStr,
      totalAmountPaise: totalAmountPaise.toString(),
      fishermanCount: eligible.length,
      requestedByUserId: params.actorUserId,
      requestedByName: params.actorFullName,
      nowIso,
    });

    const items: Array<{
      itemId: string;
      fishermanId: string;
      fishermanName: string;
      welfareBoardNo: string;
      amountPaise: string;
    }> = [];

    for (const row of eligible) {
      const itemId = `BNI-${crypto.randomUUID()}`;
      await insertBonusReleaseItemInTx(tx, {
        itemId,
        releaseId,
        tenantId: params.tenantId,
        fishermanId: row.fishermanId,
        bonusEscrowAccountId: row.bonusEscrowAccountId,
        payableAccountId: row.payableAccountId,
        amountPaise: row.amountPaise.toString(),
        nowIso,
      });
      items.push({
        itemId,
        fishermanId: row.fishermanId,
        fishermanName: row.fullName,
        welfareBoardNo: row.welfareBoardNo,
        amountPaise: row.amountPaise.toString(),
      });
    }

    await auditInTx(tx, {
      tenantId: params.tenantId,
      actorUserId: params.actorUserId,
      actorRole: params.actorRole,
      actionCode: 'BONUS_ESCROW_RELEASE_PROPOSED',
      targetType: 'BONUS_RELEASE',
      targetId: releaseId,
      details: {
        releaseCode,
        releaseLabel,
        releaseYear,
        releaseMonth,
        businessDate: businessDateStr,
        totalAmountPaise: totalAmountPaise.toString(),
        fishermanCount: eligible.length,
        excludedUnverifiedCount: excludedUnverified.length,
      },
    });

    return {
      releaseId,
      releaseCode,
      releaseLabel,
      releaseYear,
      releaseMonth,
      businessDate: businessDateStr,
      status: 'PENDING_SECOND_APPROVAL' as const,
      totalAmountPaise: totalAmountPaise.toString(),
      fishermanCount: eligible.length,
      requestedByUserId: params.actorUserId,
      requestedByName: params.actorFullName,
      items,
      excludedUnverified,
    };
  });
}

export async function approveAndPayBonusEscrowRelease(
  db: DbPort,
  params: {
    tenantId: string;
    actorUserId: string;
    actorRole: string;
    actorFullName: string;
    releaseId: string;
    approvalNote?: string | undefined;
  }
) {
  return db.transaction(async (tx) => {
    const run = await lockBonusReleaseRunInTx(
      tx,
      params.tenantId,
      params.releaseId
    );
    if (!run) {
      throw new AppError(
        'NOT_FOUND',
        `Bonus escrow release "${params.releaseId}" not found.`,
        404
      );
    }
    if (run.status !== 'PENDING_SECOND_APPROVAL') {
      throw new AppError(
        'CONFLICT',
        `Bonus escrow release "${run.release_code}" is already in status ${run.status}.`,
        409
      );
    }
    if (run.requested_by_user_id === params.actorUserId) {
      throw new AppError(
        'DUAL_OPERATOR_REQUIRED',
        'Two-person approval required: the operator approving a Fisher Bonus Escrow release must differ from the requesting operator.',
        403
      );
    }

    const items = await fetchBonusReleaseItemsByRunIds(tx, params.tenantId, [
      run.release_id,
    ]);
    if (items.length === 0) {
      throw new AppError(
        'VALIDATION_ERROR',
        `Bonus release "${run.release_code}" has no line items to settle.`,
        422
      );
    }

    const bankClearingAccountId = await resolveOrCreateBankClearingAccountInPayoutsTx(
      tx,
      params.tenantId
    );
    const escrowAccountRows = await lockAccountsByIdsInTx(
      tx,
      params.tenantId,
      items.map((i) => i.bonus_escrow_account_id)
    );
    const escrowBalanceByAccount = new Map(
      escrowAccountRows.map((a) => [a.account_id, BigInt(a.balance_paise)])
    );

    const verifiedBankByFisher = new Map<string, string>();
    let totalAmountPaise = 0n;
    const bonusJournalEntries: JournalEntryDraft[] = [];
    const payoutJournalEntries: JournalEntryDraft[] = [];

    for (const item of items) {
      const itemAmount = BigInt(item.amount_paise);
      const currentEscrowBal =
        escrowBalanceByAccount.get(item.bonus_escrow_account_id) ?? 0n;
      if (currentEscrowBal < itemAmount) {
        throw new AppError(
          'INSUFFICIENT_BONUS_ESCROW',
          `Fisherman ${item.fisherman_name} (${item.fisherman_id}) escrow balance (${currentEscrowBal.toString()} paise) is below proposed release (${itemAmount.toString()} paise).`,
          422
        );
      }

      const verifiedBank = await resolveVerifiedBankAccountForPayoutInTx(
        tx,
        params.tenantId,
        'FISHERMAN',
        item.fisherman_id
      );
      if (!verifiedBank) {
        throw new AppError(
          'UNVERIFIED_BENEFICIARY_BANK',
          `Fisherman ${item.fisherman_name} (${item.fisherman_id}) no longer has an active VERIFIED bank account.`,
          422
        );
      }
      verifiedBankByFisher.set(item.fisherman_id, verifiedBank.bankAccountId);

      // Journal 1: Release from Fisher Bonus Escrow -> Fisher Payable
      bonusJournalEntries.push(
        {
          accountId: item.bonus_escrow_account_id,
          direction: 'D',
          amountPaise: itemAmount,
        },
        {
          accountId: item.payable_account_id,
          direction: 'C',
          amountPaise: itemAmount,
        }
      );

      // Journal 2: Payout Batch transfers exact released amount from Fisher Payable -> Bank Clearing
      payoutJournalEntries.push({
        accountId: item.payable_account_id,
        direction: 'D',
        amountPaise: itemAmount,
      });
      totalAmountPaise += itemAmount;
    }

    payoutJournalEntries.push({
      accountId: bankClearingAccountId,
      direction: 'C',
      amountPaise: totalAmountPaise,
    });

    const nowIso = new Date().toISOString();
    const schedule = await fetchTenantBonusSchedule(tx, params.tenantId);
    const bonusJournalId = `JRN-${run.release_id}`;
    const approvalNote = params.approvalNote?.trim() || null;

    await postJournalInTx(tx, {
      tenantId: params.tenantId,
      journalId: bonusJournalId,
      referenceType: 'BONUS_RELEASE',
      referenceId: run.release_id,
      description: `Fisher Bonus Escrow release ${run.release_code} (${run.release_label}) — ${items.length} fishermen`,
      entries: bonusJournalEntries,
      createdAtIso: nowIso,
      authorizedByUser1: run.requested_by_user_id,
      authorizedByUser2: params.actorUserId,
      reasonNote: approvalNote ?? run.release_label,
    });

    const seqNum = (await countPayoutBatchesInTx(tx, params.tenantId)) + 1;
    const dateStamp = businessDateCompact(nowIso, schedule.timezone);
    const payoutBatchId = `BATCH-${crypto.randomUUID()}`;
    const payoutBatchCode = `${schedule.shortCode}-BONPAY-${dateStamp}-${String(seqNum).padStart(2, '0')}`;
    const payoutJournalId = `JRN-${payoutBatchId}`;

    await insertPayoutBatchRowInTx(tx, {
      batchId: payoutBatchId,
      tenantId: params.tenantId,
      batchCode: payoutBatchCode,
      beneficiaryKind: 'FISHERMAN_BONUS_RELEASE',
      totalAmountPaise: totalAmountPaise.toString(),
      itemCount: items.length,
      nowIso,
    });

    for (const item of items) {
      const bankAccountId = verifiedBankByFisher.get(item.fisherman_id)!;
      await insertPayoutBatchItemRowInTx(tx, {
        itemId: `PBI-${crypto.randomUUID()}`,
        batchId: payoutBatchId,
        tenantId: params.tenantId,
        fishermanId: item.fisherman_id,
        beneficiaryType: 'FISHERMAN',
        beneficiaryEntityId: item.fisherman_id,
        bankAccountId,
        accountId: item.payable_account_id,
        amountPaise: item.amount_paise,
      });
    }

    await postJournalInTx(tx, {
      tenantId: params.tenantId,
      journalId: payoutJournalId,
      referenceType: 'PAYOUT_BATCH',
      referenceId: payoutBatchId,
      description: `Bonus release payout batch ${payoutBatchCode} for ${run.release_code} (${items.length} verified fishermen)`,
      entries: payoutJournalEntries,
      createdAtIso: nowIso,
      authorizedByUser1: run.requested_by_user_id,
      authorizedByUser2: params.actorUserId,
    });

    await markBonusReleaseApprovedInTx(tx, {
      tenantId: params.tenantId,
      releaseId: run.release_id,
      approvedByUserId: params.actorUserId,
      approvedByName: params.actorFullName,
      approvalNote,
      journalId: bonusJournalId,
      payoutBatchId,
      nowIso,
    });

    await auditInTx(tx, {
      tenantId: params.tenantId,
      actorUserId: params.actorUserId,
      actorRole: params.actorRole,
      actionCode: 'BONUS_ESCROW_RELEASE_APPROVED',
      targetType: 'BONUS_RELEASE',
      targetId: run.release_id,
      details: {
        releaseCode: run.release_code,
        requestedByUserId: run.requested_by_user_id,
        approvedByUserId: params.actorUserId,
        approvalNote,
        journalId: bonusJournalId,
        payoutBatchId,
        payoutBatchCode,
        payoutJournalId,
        totalAmountPaise: totalAmountPaise.toString(),
        fishermanCount: items.length,
      },
    });

    return {
      releaseId: run.release_id,
      releaseCode: run.release_code,
      status: 'APPROVED_PAID' as const,
      totalAmountPaise: totalAmountPaise.toString(),
      fishermanCount: items.length,
      journalId: bonusJournalId,
      payoutBatchId,
      payoutBatchCode,
      payoutJournalId,
      approvedByUserId: params.actorUserId,
      approvedByName: params.actorFullName,
      approvedAt: nowIso,
    };
  });
}
