import type { DbPort } from '@server/ports/db.ts';
import type { BeneficiaryType } from '@shared/domain/bank-account.ts';

export interface PayableAccountRow {
  readonly account_id: string;
  readonly kind: string;
  readonly name_en: string;
  readonly owner_entity_id: string | null;
  readonly balance_paise: string;
}

export interface PayoutBatchItemDetailRow {
  readonly item_id: string;
  readonly batch_id: string;
  readonly tenant_id: string;
  readonly fisherman_id: string | null;
  readonly beneficiary_type: BeneficiaryType;
  readonly beneficiary_entity_id: string | null;
  readonly bank_account_id: string | null;
  readonly account_id: string;
  readonly amount_paise: string;
  readonly item_status: 'PENDING' | 'PAID' | 'FAILED' | 'RETURNED';
  readonly item_utr: string | null;
  readonly failure_reason: string | null;
  readonly compensating_journal_id: string | null;
  readonly retried_in_batch_id: string | null;
  readonly reconciled_at: string | null;
  readonly holder_name: string | null;
  readonly ifsc_code: string | null;
  readonly account_number_masked: string | null;
  readonly verification_status: string | null;
}

export async function lockPayableAccountsByKindsInTx(
  tx: DbPort,
  tenantId: string,
  accountKinds: ReadonlyArray<string>
): Promise<ReadonlyArray<PayableAccountRow>> {
  const res = await tx.query<PayableAccountRow>(
    `SELECT account_id, kind, name_en, owner_entity_id, balance_paise::text AS balance_paise
     FROM ledger.accounts
     WHERE tenant_id = $1 AND kind = ANY($2::text[]) AND balance_paise > 0
     ORDER BY account_id ASC
     FOR UPDATE`,
    [tenantId, [...accountKinds]]
  );
  return res.rows;
}

export async function lockSpecificAccountInTx(tx: DbPort, tenantId: string, accountId: string) {
  const res = await tx.query<PayableAccountRow>(
    `SELECT account_id, kind, name_en, owner_entity_id, balance_paise::text AS balance_paise
     FROM ledger.accounts WHERE tenant_id = $1 AND account_id = $2 FOR UPDATE`,
    [tenantId, accountId]
  );
  return res.rows[0] ?? null;
}

export async function countPayoutBatchesInTx(tx: DbPort, tenantId: string): Promise<number> {
  const cntRes = await tx.query<{ cnt: number }>(
    `SELECT COUNT(*)::int AS cnt FROM ledger.payout_batches WHERE tenant_id = $1`,
    [tenantId]
  );
  return cntRes.rows[0]?.cnt ?? 0;
}

export async function fetchTenantShortCodeInTx(tx: DbPort, tenantId: string): Promise<string> {
  const res = await tx.query<{ short_code: string | null }>(
    `SELECT short_code FROM core.tenants WHERE tenant_id = $1`,
    [tenantId]
  );
  return res.rows[0]?.short_code || 'HRB';
}

export async function fetchTenantShortCodeAndTimezoneInTx(
  tx: DbPort,
  tenantId: string
): Promise<{ shortCode: string; timezone: string }> {
  const res = await tx.query<{ short_code: string | null; timezone: string | null }>(
    `SELECT short_code, COALESCE(timezone, 'Asia/Kolkata') AS timezone FROM core.tenants WHERE tenant_id = $1`,
    [tenantId]
  );
  return {
    shortCode: res.rows[0]?.short_code || 'HRB',
    timezone: res.rows[0]?.timezone || 'Asia/Kolkata',
  };
}

export async function insertPayoutBatchRowInTx(
  tx: DbPort,
  params: {
    batchId: string;
    tenantId: string;
    batchCode: string;
    beneficiaryKind: string;
    totalAmountPaise: string;
    itemCount: number;
    retryOfBatchId?: string | null;
    nowIso: string;
  }
): Promise<void> {
  await tx.query(
    `INSERT INTO ledger.payout_batches (
      batch_id, tenant_id, batch_code, beneficiary_kind,
      total_amount_paise, item_count, status, lifecycle_state,
      retry_of_batch_id, bank_utr, reconciled_at, created_at
    ) VALUES ($1, $2, $3, $4, $5, $6, 'GENERATED_CSV', 'GENERATED', $7, NULL, NULL, $8)`,
    [
      params.batchId, params.tenantId, params.batchCode, params.beneficiaryKind,
      params.totalAmountPaise, params.itemCount, params.retryOfBatchId ?? null, params.nowIso,
    ]
  );
}

export async function insertPayoutBatchItemRowInTx(
  tx: DbPort,
  params: {
    itemId: string;
    batchId: string;
    tenantId: string;
    fishermanId: string | null;
    beneficiaryType: BeneficiaryType;
    beneficiaryEntityId: string;
    bankAccountId: string;
    accountId: string;
    amountPaise: string;
  }
): Promise<void> {
  await tx.query(
    `INSERT INTO ledger.payout_batch_items (
      item_id, batch_id, tenant_id, fisherman_id, beneficiary_type,
      beneficiary_entity_id, bank_account_id, account_id, amount_paise, item_status
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'PENDING')`,
    [
      params.itemId, params.batchId, params.tenantId, params.fishermanId,
      params.beneficiaryType, params.beneficiaryEntityId, params.bankAccountId,
      params.accountId, params.amountPaise,
    ]
  );
}

export async function fetchPayoutBatchByRef(tx: DbPort, tenantId: string, batchRef: string, forUpdate = false) {
  const res = await tx.query<{
    batch_id: string;
    batch_code: string;
    beneficiary_kind: string;
    status: string;
    lifecycle_state: string;
    total_amount_paise: string;
    item_count: number;
    bank_utr: string | null;
    submitted_at: string | null;
    exported_format: string | null;
    exported_at: string | null;
    retry_of_batch_id: string | null;
    created_at: string;
  }>(
    `SELECT batch_id, batch_code, beneficiary_kind, status, lifecycle_state,
            total_amount_paise::text AS total_amount_paise, item_count, bank_utr,
            submitted_at::text AS submitted_at, exported_format, exported_at::text AS exported_at,
            retry_of_batch_id, created_at::text AS created_at
     FROM ledger.payout_batches
     WHERE tenant_id = $1 AND (UPPER(batch_id) = UPPER($2) OR UPPER(batch_code) = UPPER($2))
     ${forUpdate ? 'FOR UPDATE' : ''}`,
    [tenantId, batchRef]
  );
  return res.rows[0] ?? null;
}

export async function listPayoutBatchItemsDetailed(
  tx: DbPort,
  tenantId: string,
  batchId: string,
  forUpdate = false
): Promise<ReadonlyArray<PayoutBatchItemDetailRow>> {
  const res = await tx.query<PayoutBatchItemDetailRow>(
    `SELECT i.item_id, i.batch_id, i.tenant_id, i.fisherman_id,
            i.beneficiary_type, i.beneficiary_entity_id, i.bank_account_id,
            i.account_id, i.amount_paise::text AS amount_paise,
            i.item_status, i.item_utr, i.failure_reason,
            i.compensating_journal_id, i.retried_in_batch_id,
            i.reconciled_at::text AS reconciled_at,
            b.holder_name, b.ifsc_code, b.account_number_masked, b.verification_status
     FROM ledger.payout_batch_items i
     LEFT JOIN harbour.beneficiary_bank_accounts b
       ON b.tenant_id = i.tenant_id AND b.bank_account_id = i.bank_account_id
     WHERE i.tenant_id = $1 AND i.batch_id = $2
     ORDER BY i.item_id ASC
     ${forUpdate ? 'FOR UPDATE OF i' : ''}`,
    [tenantId, batchId]
  );
  return res.rows;
}

export async function markPayoutBatchExportedInTx(
  tx: DbPort,
  tenantId: string,
  batchId: string,
  format: string,
  nowIso: string
): Promise<void> {
  await tx.query(
    `UPDATE ledger.payout_batches SET exported_format = $1, exported_at = $2 WHERE tenant_id = $3 AND batch_id = $4`,
    [format, nowIso, tenantId, batchId]
  );
}

export async function markPayoutBatchSubmittedInTx(
  tx: DbPort,
  tenantId: string,
  batchId: string,
  actorUserId: string,
  nowIso: string
): Promise<void> {
  await tx.query(
    `UPDATE ledger.payout_batches
     SET status = 'SUBMITTED', lifecycle_state = 'SUBMITTED', submitted_at = $1, submitted_by_user_id = $2
     WHERE tenant_id = $3 AND batch_id = $4`,
    [nowIso, actorUserId, tenantId, batchId]
  );
}

export async function updatePayoutBatchItemOutcomeInTx(
  tx: DbPort,
  params: {
    tenantId: string;
    itemId: string;
    itemStatus: 'PAID' | 'FAILED' | 'RETURNED';
    itemUtr: string | null;
    failureReason: string | null;
    compensatingJournalId: string | null;
    nowIso: string;
  }
): Promise<void> {
  await tx.query(
    `UPDATE ledger.payout_batch_items
     SET item_status = $1, item_utr = $2, failure_reason = $3,
         compensating_journal_id = $4, reconciled_at = $5
     WHERE tenant_id = $6 AND item_id = $7`,
    [
      params.itemStatus, params.itemUtr, params.failureReason,
      params.compensatingJournalId, params.nowIso, params.tenantId, params.itemId,
    ]
  );
}

export async function updatePayoutBatchLifecycleInTx(
  tx: DbPort,
  params: {
    tenantId: string;
    batchId: string;
    status: string;
    lifecycleState: 'GENERATED' | 'SUBMITTED' | 'PARTIALLY_RECONCILED' | 'RECONCILED';
    bankUtr?: string | null;
    reconciledAt?: string | null;
  }
): Promise<void> {
  await tx.query(
    `UPDATE ledger.payout_batches
     SET status = $1, lifecycle_state = $2,
         bank_utr = COALESCE($3, bank_utr),
         reconciled_at = COALESCE($4, reconciled_at)
     WHERE tenant_id = $5 AND batch_id = $6`,
    [params.status, params.lifecycleState, params.bankUtr ?? null, params.reconciledAt ?? null, params.tenantId, params.batchId]
  );
}

export async function markFailedItemsRetriedInTx(
  tx: DbPort,
  tenantId: string,
  itemIds: ReadonlyArray<string>,
  retryBatchId: string
): Promise<void> {
  await tx.query(
    `UPDATE ledger.payout_batch_items
     SET retried_in_batch_id = $1
     WHERE tenant_id = $2 AND item_id = ANY($3::text[])`,
    [retryBatchId, tenantId, [...itemIds]]
  );
}

export async function findBuyerReceiptByIdempotencyInTx(tx: DbPort, tenantId: string, idempotencyKey: string) {
  const res = await tx.query<{
    receipt_id: string; buyer_id: string; journal_id: string; amount_paise: string; payment_reference: string;
  }>(
    `SELECT receipt_id, buyer_id, journal_id, amount_paise::text AS amount_paise, payment_reference
     FROM ledger.buyer_receipts WHERE tenant_id = $1 AND idempotency_key = $2`,
    [tenantId, idempotencyKey]
  );
  return res.rows[0] ?? null;
}

export async function fetchBuyerUnsettledPayablesInTx(tx: DbPort, tenantId: string, buyerId: string): Promise<string> {
  const res = await tx.query<{ unsettled_payables_paise: string }>(
    `SELECT unsettled_payables_paise::text AS unsettled_payables_paise FROM harbour.buyers WHERE buyer_id = $1 AND tenant_id = $2`,
    [buyerId, tenantId]
  );
  return res.rows[0]?.unsettled_payables_paise ?? '0';
}

export async function lockBuyerForReceiptInTx(tx: DbPort, tenantId: string, buyerId: string) {
  const res = await tx.query<{
    buyer_id: string; buyer_name: string; unsettled_payables_paise: string; receivable_account_id: string;
  }>(
    `SELECT buyer_id, buyer_name, unsettled_payables_paise::text AS unsettled_payables_paise, receivable_account_id
     FROM harbour.buyers WHERE buyer_id = $1 AND tenant_id = $2 FOR UPDATE`,
    [buyerId, tenantId]
  );
  return res.rows[0] ?? null;
}

export async function finalizeBuyerReceiptInTx(
  tx: DbPort,
  params: {
    tenantId: string; buyerId: string; newUnsettledPaise: string; receiptId: string;
    amountPaise: string; referenceNo: string; idempotencyKey: string;
    journalId: string; actorUserId: string; nowIso: string;
  }
): Promise<void> {
  await tx.query(
    `UPDATE harbour.buyers SET unsettled_payables_paise = $1 WHERE buyer_id = $2 AND tenant_id = $3`,
    [params.newUnsettledPaise, params.buyerId, params.tenantId]
  );
  await tx.query(
    `INSERT INTO ledger.buyer_receipts (
      receipt_id, tenant_id, buyer_id, amount_paise, payment_reference,
      idempotency_key, journal_id, recorded_by_user_id, created_at
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [
      params.receiptId, params.tenantId, params.buyerId, params.amountPaise, params.referenceNo,
      params.idempotencyKey, params.journalId, params.actorUserId, params.nowIso,
    ]
  );
}

export async function resolveOrCreateBankClearingAccountInPayoutsTx(tx: DbPort, tenantId: string): Promise<string> {
  const bankRes = await tx.query<{ account_id: string }>(
    `SELECT account_id FROM ledger.accounts WHERE tenant_id = $1 AND kind = 'BANK_CLEARING' ORDER BY account_id ASC LIMIT 1`,
    [tenantId]
  );
  if (bankRes.rows[0]?.account_id) return bankRes.rows[0].account_id;
  const fallbackBankId = `ACC-BANK-${tenantId}`;
  await tx.query(
    `INSERT INTO ledger.accounts (account_id, tenant_id, kind, code, name_en, owner_entity_id, balance_paise)
     VALUES ($1, $2, 'BANK_CLEARING', '1100-BANK', 'HMS Nodal Bank Clearing Account', $2, 0)
     ON CONFLICT (account_id) DO NOTHING`,
    [fallbackBankId, tenantId]
  );
  return fallbackBankId;
}

export async function lockPayoutBatchByRefInTx(tx: DbPort, tenantId: string, batchRef: string) {
  return fetchPayoutBatchByRef(tx, tenantId, batchRef, true);
}

export async function findDuplicateBatchUtrInTx(
  tx: DbPort,
  tenantId: string,
  bankUtr: string,
  excludeBatchId: string
) {
  const res = await tx.query<{ batch_id: string }>(
    `SELECT batch_id FROM ledger.payout_batches WHERE tenant_id = $1 AND bank_utr = $2 AND batch_id <> $3 LIMIT 1`,
    [tenantId, bankUtr, excludeBatchId]
  );
  return res.rows[0] ?? null;
}

export async function updatePayoutBatchReconciledInTx(
  tx: DbPort,
  params: { tenantId: string; batchRef: string; byExactId: boolean; bankUtr: string; nowIso: string }
) {
  const whereClause = params.byExactId
    ? `tenant_id = $3 AND batch_id = $4`
    : `tenant_id = $3 AND (UPPER(batch_id) = UPPER($4) OR UPPER(batch_code) = UPPER($4))`;
  const res = await tx.query<{ batch_id: string; batch_code: string; status: string; bank_utr: string }>(
    `UPDATE ledger.payout_batches
     SET status = 'RECONCILED_UTR', lifecycle_state = 'RECONCILED', bank_utr = $1, reconciled_at = $2
     WHERE ${whereClause}
     RETURNING batch_id, batch_code, status, bank_utr`,
    [params.bankUtr, params.nowIso, params.tenantId, params.batchRef]
  );
  const row = res.rows[0] ?? null;
  if (row) {
    await tx.query(
      `UPDATE ledger.payout_batch_items
       SET item_status = 'PAID', item_utr = COALESCE(item_utr, $1), reconciled_at = COALESCE(reconciled_at, $2)
       WHERE tenant_id = $3 AND batch_id = $4 AND item_status = 'PENDING'`,
      [params.bankUtr, params.nowIso, params.tenantId, row.batch_id]
    );
  }
  return row;
}

export async function listTenantPayoutBatchesInTx(tx: DbPort, tenantId: string) {
  const res = await tx.query<{ batch_id: string; batch_code: string; status: string; lifecycle_state: string }>(
    `SELECT batch_id, batch_code, status, lifecycle_state FROM ledger.payout_batches WHERE tenant_id = $1 ORDER BY created_at DESC`,
    [tenantId]
  );
  return res.rows;
}

export async function enqueuePayoutReadyOutboxEventsInTx(
  tx: DbPort,
  params: { tenantId: string; batchId: string; batchCode: string; bankUtr: string; nowIso: string; onlyItemIds?: ReadonlyArray<string> }
): Promise<void> {
  const itemFilter = params.onlyItemIds && params.onlyItemIds.length > 0 ? `AND item_id = ANY($3::text[])` : '';
  const queryParams = params.onlyItemIds && params.onlyItemIds.length > 0
    ? [params.tenantId, params.batchId, [...params.onlyItemIds]]
    : [params.tenantId, params.batchId];
  const itemsRes = await tx.query<{
    item_id: string; fisherman_id: string | null; beneficiary_entity_id: string | null; amount_paise: string;
  }>(
    `SELECT item_id, fisherman_id, beneficiary_entity_id, amount_paise::text AS amount_paise
     FROM ledger.payout_batch_items WHERE tenant_id = $1 AND batch_id = $2 ${itemFilter}`,
    queryParams
  );
  for (const item of itemsRes.rows) {
    const recipient = item.beneficiary_entity_id ?? item.fisherman_id ?? item.item_id;
    await tx.query(
      `INSERT INTO sync.outbox_events (
        event_id, tenant_id, channel, recipient, template_code, payload_json, status, created_at
      ) VALUES ($1, $2, 'SMS', $3, 'PAYOUT_READY', $4, 'PENDING', $5)
      ON CONFLICT (event_id) DO NOTHING`,
      [
        `OUT-PAY-${item.item_id}`, params.tenantId, recipient,
        JSON.stringify({ batchCode: params.batchCode, bankUtr: params.bankUtr, amountPaise: item.amount_paise }),
        params.nowIso,
      ]
    );
  }
}

export async function lockBuyerForTopupInTx(tx: DbPort, tenantId: string, buyerId: string) {
  const res = await tx.query<{
    buyer_id: string; buyer_name: string; paddle_no: number; escrow_balance_paise: string;
    approved_credit_paise: string; unsettled_payables_paise: string; active_holds_paise: string; receivable_account_id: string;
  }>(
    `SELECT buyer_id, buyer_name, paddle_no, escrow_balance_paise::text AS escrow_balance_paise,
            approved_credit_paise::text AS approved_credit_paise, unsettled_payables_paise::text AS unsettled_payables_paise,
            active_holds_paise::text AS active_holds_paise, receivable_account_id
     FROM harbour.buyers WHERE buyer_id = $1 AND tenant_id = $2 FOR UPDATE`,
    [buyerId, tenantId]
  );
  return res.rows[0] ?? null;
}

export async function applyBuyerEscrowTopupInTx(
  tx: DbPort,
  params: {
    tenantId: string; buyerId: string; newEscrowBalancePaise: string; newUnsettledPayablesPaise: string;
    receiptId: string; amountPaise: string; referenceNo: string; idempotencyKey: string;
    journalId: string; actorUserId: string; nowIso: string;
  }
): Promise<void> {
  await tx.query(
    `UPDATE harbour.buyers SET escrow_balance_paise = $1, unsettled_payables_paise = $2 WHERE buyer_id = $3 AND tenant_id = $4`,
    [params.newEscrowBalancePaise, params.newUnsettledPayablesPaise, params.buyerId, params.tenantId]
  );
  await tx.query(
    `INSERT INTO ledger.buyer_receipts (
      receipt_id, tenant_id, buyer_id, amount_paise, payment_reference,
      idempotency_key, journal_id, recorded_by_user_id, created_at
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [
      params.receiptId, params.tenantId, params.buyerId, params.amountPaise, params.referenceNo,
      params.idempotencyKey, params.journalId, params.actorUserId, params.nowIso,
    ]
  );
}

export interface PersistedTripSettlementRow {
  readonly trip_settlement_id: string; readonly tenant_id: string; readonly vessel_id: string;
  readonly fisherman_id: string; readonly trip_date: string; readonly net_proceeds_paise: string;
  readonly diesel_paise: string; readonly ice_paise: string; readonly harbour_fees_paise: string;
  readonly provisions_paise: string; readonly total_expenses_paise: string; readonly boat_share_pct: number;
  readonly crew_count: number; readonly boat_owner_net_paise: string; readonly crew_pool_paise: string;
  readonly per_crew_share_paise: string; readonly notes: string | null; readonly recorded_by_user_id: string;
  readonly created_at: string;
}

export async function findVesselForTripInTx(tx: DbPort, tenantId: string, vesselId: string) {
  const res = await tx.query<{ vessel_id: string; owner_fisherman_id: string; vessel_name_en: string }>(
    `SELECT vessel_id, owner_fisherman_id, vessel_name_en FROM harbour.vessels WHERE tenant_id = $1 AND vessel_id = $2`,
    [tenantId, vesselId]
  );
  return res.rows[0] ?? null;
}

export async function insertTripSettlementInTx(tx: DbPort, row: PersistedTripSettlementRow): Promise<PersistedTripSettlementRow> {
  await tx.query(
    `INSERT INTO harbour.trip_settlements (
      trip_settlement_id, tenant_id, vessel_id, fisherman_id, trip_date,
      net_proceeds_paise, diesel_paise, ice_paise, harbour_fees_paise, provisions_paise,
      total_expenses_paise, boat_share_pct, crew_count, boat_owner_net_paise,
      crew_pool_paise, per_crew_share_paise, notes, recorded_by_user_id, created_at
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19)`,
    [
      row.trip_settlement_id, row.tenant_id, row.vessel_id, row.fisherman_id, row.trip_date,
      row.net_proceeds_paise, row.diesel_paise, row.ice_paise, row.harbour_fees_paise, row.provisions_paise,
      row.total_expenses_paise, row.boat_share_pct, row.crew_count, row.boat_owner_net_paise,
      row.crew_pool_paise, row.per_crew_share_paise, row.notes, row.recorded_by_user_id, row.created_at,
    ]
  );
  return row;
}

export async function listTripSettlementsForTenant(
  db: DbPort,
  tenantId: string,
  fishermanId?: string
): Promise<ReadonlyArray<PersistedTripSettlementRow>> {
  const filter = fishermanId ? `AND fisherman_id = $2` : '';
  const params = fishermanId ? [tenantId, fishermanId] : [tenantId];
  const res = await db.query<PersistedTripSettlementRow>(
    `SELECT trip_settlement_id, tenant_id, vessel_id, fisherman_id, trip_date,
            net_proceeds_paise::text AS net_proceeds_paise, diesel_paise::text AS diesel_paise,
            ice_paise::text AS ice_paise, harbour_fees_paise::text AS harbour_fees_paise,
            provisions_paise::text AS provisions_paise, total_expenses_paise::text AS total_expenses_paise,
            boat_share_pct, crew_count, boat_owner_net_paise::text AS boat_owner_net_paise,
            crew_pool_paise::text AS crew_pool_paise, per_crew_share_paise::text AS per_crew_share_paise,
            notes, recorded_by_user_id, created_at
     FROM harbour.trip_settlements WHERE tenant_id = $1 ${filter} ORDER BY created_at DESC LIMIT 50`,
    params
  );
  return res.rows;
}
