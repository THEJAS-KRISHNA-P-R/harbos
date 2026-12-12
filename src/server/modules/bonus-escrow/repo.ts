import type { DbPort } from '@server/ports/db.ts';

export interface BonusEscrowBalanceRow {
  readonly fisherman_id: string;
  readonly full_name: string;
  readonly welfare_board_no: string;
  readonly bonus_escrow_account_id: string;
  readonly payable_account_id: string;
  readonly balance_paise: string;
}

export interface BonusReleaseRunRow {
  readonly release_id: string;
  readonly tenant_id: string;
  readonly release_code: string;
  readonly release_label: string;
  readonly release_year: number;
  readonly release_month: number;
  readonly business_date: string;
  readonly status: 'PENDING_SECOND_APPROVAL' | 'APPROVED_PAID' | 'CANCELLED';
  readonly total_amount_paise: string;
  readonly fisherman_count: number;
  readonly requested_by_user_id: string;
  readonly requested_by_name: string;
  readonly requested_at: string;
  readonly approved_by_user_id: string | null;
  readonly approved_by_name: string | null;
  readonly approved_at: string | null;
  readonly approval_note: string | null;
  readonly journal_id: string | null;
  readonly payout_batch_id: string | null;
  readonly payout_batch_code: string | null;
  readonly payout_batch_status: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

export interface BonusReleaseItemRow {
  readonly item_id: string;
  readonly release_id: string;
  readonly tenant_id: string;
  readonly fisherman_id: string;
  readonly fisherman_name: string;
  readonly welfare_board_no: string;
  readonly bonus_escrow_account_id: string;
  readonly payable_account_id: string;
  readonly amount_paise: string;
  readonly created_at: string;
}

export async function fetchTenantBonusSchedule(
  db: DbPort,
  tenantId: string
): Promise<{ releaseMonth: number; timezone: string; shortCode: string }> {
  const res = await db.query<{
    bonus_release_month: number | null;
    timezone: string | null;
    short_code: string | null;
  }>(
    `SELECT COALESCE(bonus_release_month, 8)::int AS bonus_release_month,
            COALESCE(timezone, 'Asia/Kolkata') AS timezone,
            short_code
     FROM core.tenants
     WHERE tenant_id = $1`,
    [tenantId]
  );
  return {
    releaseMonth: res.rows[0]?.bonus_release_month ?? 8,
    timezone: res.rows[0]?.timezone || 'Asia/Kolkata',
    shortCode: res.rows[0]?.short_code || 'HRB',
  };
}

export async function updateTenantBonusReleaseMonthInTx(
  tx: DbPort,
  tenantId: string,
  releaseMonth: number
): Promise<void> {
  await tx.query(
    `UPDATE core.tenants SET bonus_release_month = $1 WHERE tenant_id = $2`,
    [releaseMonth, tenantId]
  );
}

export async function listBonusEscrowBalancesForTenant(
  db: DbPort,
  tenantId: string,
  forUpdate = false
): Promise<ReadonlyArray<BonusEscrowBalanceRow>> {
  const res = await db.query<BonusEscrowBalanceRow>(
    `SELECT f.fisherman_id, f.full_name, f.welfare_board_no,
            f.bonus_escrow_account_id, f.payable_account_id,
            a.balance_paise::text AS balance_paise
     FROM harbour.fishermen f
     JOIN ledger.accounts a
       ON a.tenant_id = f.tenant_id
      AND a.account_id = f.bonus_escrow_account_id
      AND a.kind = 'FISHERMAN_BONUS_ESCROW'
     WHERE f.tenant_id = $1
       AND a.balance_paise > 0
     ORDER BY f.fisherman_id ASC
     ${forUpdate ? 'FOR UPDATE OF a' : ''}`,
    [tenantId]
  );
  return res.rows;
}

export async function listBonusReleaseRunsForTenant(
  db: DbPort,
  tenantId: string
): Promise<ReadonlyArray<BonusReleaseRunRow>> {
  const res = await db.query<BonusReleaseRunRow>(
    `SELECT r.release_id, r.tenant_id, r.release_code, r.release_label,
            r.release_year, r.release_month, r.business_date, r.status,
            r.total_amount_paise::text AS total_amount_paise, r.fisherman_count,
            r.requested_by_user_id, r.requested_by_name, r.requested_at,
            r.approved_by_user_id, r.approved_by_name, r.approved_at,
            r.approval_note, r.journal_id, r.payout_batch_id,
            pb.batch_code AS payout_batch_code, pb.status AS payout_batch_status,
            r.created_at, r.updated_at
     FROM harbour.bonus_release_runs r
     LEFT JOIN ledger.payout_batches pb
       ON pb.tenant_id = r.tenant_id AND pb.batch_id = r.payout_batch_id
     WHERE r.tenant_id = $1
     ORDER BY r.created_at DESC
     LIMIT 50`,
    [tenantId]
  );
  return res.rows;
}

export async function fetchBonusReleaseItemsByRunIds(
  db: DbPort,
  tenantId: string,
  releaseIds: ReadonlyArray<string>
): Promise<ReadonlyArray<BonusReleaseItemRow>> {
  if (releaseIds.length === 0) return [];
  const res = await db.query<BonusReleaseItemRow>(
    `SELECT i.item_id, i.release_id, i.tenant_id, i.fisherman_id,
            f.full_name AS fisherman_name, f.welfare_board_no,
            i.bonus_escrow_account_id, i.payable_account_id,
            i.amount_paise::text AS amount_paise, i.created_at
     FROM harbour.bonus_release_items i
     JOIN harbour.fishermen f
       ON f.tenant_id = i.tenant_id AND f.fisherman_id = i.fisherman_id
     WHERE i.tenant_id = $1 AND i.release_id = ANY($2::text[])
     ORDER BY i.fisherman_id ASC`,
    [tenantId, [...releaseIds]]
  );
  return res.rows;
}

export async function countBonusReleaseRunsInTx(
  tx: DbPort,
  tenantId: string,
  releaseYear: number
): Promise<number> {
  const res = await tx.query<{ cnt: number }>(
    `SELECT COUNT(*)::int AS cnt
     FROM harbour.bonus_release_runs
     WHERE tenant_id = $1 AND release_year = $2`,
    [tenantId, releaseYear]
  );
  return res.rows[0]?.cnt ?? 0;
}

export async function findPendingBonusReleaseRunInTx(
  tx: DbPort,
  tenantId: string
): Promise<{ release_id: string; release_code: string } | null> {
  const res = await tx.query<{ release_id: string; release_code: string }>(
    `SELECT release_id, release_code
     FROM harbour.bonus_release_runs
     WHERE tenant_id = $1 AND status = 'PENDING_SECOND_APPROVAL'
     LIMIT 1`,
    [tenantId]
  );
  return res.rows[0] ?? null;
}

export async function insertBonusReleaseRunInTx(
  tx: DbPort,
  params: {
    releaseId: string;
    tenantId: string;
    releaseCode: string;
    releaseLabel: string;
    releaseYear: number;
    releaseMonth: number;
    businessDate: string;
    totalAmountPaise: string;
    fishermanCount: number;
    requestedByUserId: string;
    requestedByName: string;
    nowIso: string;
  }
): Promise<void> {
  await tx.query(
    `INSERT INTO harbour.bonus_release_runs (
      release_id, tenant_id, release_code, release_label,
      release_year, release_month, business_date, status,
      total_amount_paise, fisherman_count,
      requested_by_user_id, requested_by_name, requested_at,
      created_at, updated_at
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'PENDING_SECOND_APPROVAL', $8, $9, $10, $11, $12, $12, $12)`,
    [
      params.releaseId,
      params.tenantId,
      params.releaseCode,
      params.releaseLabel,
      params.releaseYear,
      params.releaseMonth,
      params.businessDate,
      params.totalAmountPaise,
      params.fishermanCount,
      params.requestedByUserId,
      params.requestedByName,
      params.nowIso,
    ]
  );
}

export async function insertBonusReleaseItemInTx(
  tx: DbPort,
  params: {
    itemId: string;
    releaseId: string;
    tenantId: string;
    fishermanId: string;
    bonusEscrowAccountId: string;
    payableAccountId: string;
    amountPaise: string;
    nowIso: string;
  }
): Promise<void> {
  await tx.query(
    `INSERT INTO harbour.bonus_release_items (
      item_id, release_id, tenant_id, fisherman_id,
      bonus_escrow_account_id, payable_account_id, amount_paise, created_at
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [
      params.itemId,
      params.releaseId,
      params.tenantId,
      params.fishermanId,
      params.bonusEscrowAccountId,
      params.payableAccountId,
      params.amountPaise,
      params.nowIso,
    ]
  );
}

export async function lockBonusReleaseRunInTx(
  tx: DbPort,
  tenantId: string,
  releaseId: string
): Promise<BonusReleaseRunRow | null> {
  const res = await tx.query<BonusReleaseRunRow>(
    `SELECT r.release_id, r.tenant_id, r.release_code, r.release_label,
            r.release_year, r.release_month, r.business_date, r.status,
            r.total_amount_paise::text AS total_amount_paise, r.fisherman_count,
            r.requested_by_user_id, r.requested_by_name, r.requested_at,
            r.approved_by_user_id, r.approved_by_name, r.approved_at,
            r.approval_note, r.journal_id, r.payout_batch_id,
            NULL::text AS payout_batch_code, NULL::text AS payout_batch_status,
            r.created_at, r.updated_at
     FROM harbour.bonus_release_runs r
     WHERE r.tenant_id = $1 AND r.release_id = $2
     FOR UPDATE`,
    [tenantId, releaseId]
  );
  return res.rows[0] ?? null;
}

export async function lockAccountsByIdsInTx(
  tx: DbPort,
  tenantId: string,
  accountIds: ReadonlyArray<string>
): Promise<ReadonlyArray<{ account_id: string; balance_paise: string }>> {
  const sorted = [...new Set(accountIds)].sort();
  if (sorted.length === 0) return [];
  const res = await tx.query<{ account_id: string; balance_paise: string }>(
    `SELECT account_id, balance_paise::text AS balance_paise
     FROM ledger.accounts
     WHERE tenant_id = $1 AND account_id = ANY($2::text[])
     ORDER BY account_id ASC
     FOR UPDATE`,
    [tenantId, sorted]
  );
  return res.rows;
}

export async function markBonusReleaseApprovedInTx(
  tx: DbPort,
  params: {
    tenantId: string;
    releaseId: string;
    approvedByUserId: string;
    approvedByName: string;
    approvalNote: string | null;
    journalId: string;
    payoutBatchId: string;
    nowIso: string;
  }
): Promise<void> {
  await tx.query(
    `UPDATE harbour.bonus_release_runs
     SET status = 'APPROVED_PAID',
         approved_by_user_id = $1,
         approved_by_name = $2,
         approved_at = $3,
         approval_note = $4,
         journal_id = $5,
         payout_batch_id = $6,
         updated_at = $3
     WHERE tenant_id = $7 AND release_id = $8`,
    [
      params.approvedByUserId,
      params.approvedByName,
      params.nowIso,
      params.approvalNote,
      params.journalId,
      params.payoutBatchId,
      params.tenantId,
      params.releaseId,
    ]
  );
}
