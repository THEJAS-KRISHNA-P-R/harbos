import type { DbPort } from '@server/ports/db.ts';
import type { BeneficiaryType } from '@shared/domain/bank-account.ts';

export interface BeneficiaryBankAccountRow {
  readonly bank_account_id: string; readonly tenant_id: string; readonly beneficiary_type: BeneficiaryType;
  readonly beneficiary_entity_id: string; readonly holder_name: string; readonly ifsc_code: string;
  readonly account_number_ciphertext: string; readonly account_number_masked: string; readonly account_number_hash: string;
  readonly bank_name: string | null; readonly branch_name: string | null;
  readonly verification_status: 'PENDING' | 'PENDING_SECOND_APPROVAL' | 'VERIFIED' | 'FAILED' | 'REJECTED' | 'ERASED';
  readonly verification_method: 'PENNY_DROP' | 'DUAL_OPERATOR_MANUAL' | null;
  readonly verified_at: string | null; readonly provider_validation_ref: string | null;
  readonly primary_verified_by_user_id: string | null; readonly primary_verified_at: string | null;
  readonly secondary_verified_by_user_id: string | null; readonly secondary_verified_at: string | null;
  readonly verification_notes: string | null; readonly is_active: boolean; readonly erased_at: string | null;
  readonly created_by_user_id: string; readonly created_at: string; readonly updated_at: string;
}

export interface PaymentIntentRow {
  readonly intent_id: string; readonly tenant_id: string; readonly buyer_id: string;
  readonly provider: string; readonly provider_reference: string;
  readonly channel: 'UPI_QR' | 'PAYMENT_LINK' | 'VIRTUAL_ACCOUNT';
  readonly amount_paise: string; readonly currency: string;
  readonly status: 'PENDING' | 'CAPTURED' | 'FAILED' | 'EXPIRED';
  readonly payment_url: string | null; readonly upi_intent_uri: string | null;
  readonly virtual_account_number: string | null; readonly virtual_account_ifsc: string | null;
  readonly provider_payment_id: string | null; readonly provider_utr: string | null;
  readonly receipt_id: string | null; readonly journal_id: string | null; readonly failure_reason: string | null;
  readonly expires_at: string | null; readonly captured_at: string | null;
  readonly created_by_user_id: string; readonly created_at: string; readonly updated_at: string;
}

const BANK_ACCOUNT_COLS = `bank_account_id, tenant_id, beneficiary_type, beneficiary_entity_id,
  holder_name, ifsc_code, account_number_ciphertext, account_number_masked, account_number_hash,
  bank_name, branch_name, verification_status, verification_method, verified_at::text AS verified_at,
  provider_validation_ref, primary_verified_by_user_id, primary_verified_at::text AS primary_verified_at,
  secondary_verified_by_user_id, secondary_verified_at::text AS secondary_verified_at,
  verification_notes, is_active, erased_at::text AS erased_at,
  created_by_user_id, created_at::text AS created_at, updated_at::text AS updated_at`;

const PAYMENT_INTENT_COLS = `intent_id, tenant_id, buyer_id, provider, provider_reference, channel,
  amount_paise::text AS amount_paise, currency, status, payment_url, upi_intent_uri,
  virtual_account_number, virtual_account_ifsc, provider_payment_id, provider_utr,
  receipt_id, journal_id, failure_reason, expires_at::text AS expires_at,
  captured_at::text AS captured_at, created_by_user_id, created_at::text AS created_at, updated_at::text AS updated_at`;

export async function verifyBeneficiaryEntityExistsInTx(
  tx: DbPort,
  tenantId: string,
  beneficiaryType: BeneficiaryType,
  entityId: string
): Promise<{ exists: boolean; displayName: string | null }> {
  if (beneficiaryType === 'FISHERMAN') {
    const res = await tx.query<{ full_name: string }>(
      `SELECT full_name FROM harbour.fishermen WHERE tenant_id = $1 AND fisherman_id = $2 LIMIT 1`,
      [tenantId, entityId]
    );
    return { exists: res.rows.length > 0, displayName: res.rows[0]?.full_name ?? null };
  }
  if (beneficiaryType === 'AUCTIONEER') {
    const res = await tx.query<{ auctioneer_name: string }>(
      `SELECT auctioneer_name FROM harbour.auctioneer_licences WHERE tenant_id = $1 AND licence_id = $2 LIMIT 1`,
      [tenantId, entityId]
    );
    return { exists: res.rows.length > 0, displayName: res.rows[0]?.auctioneer_name ?? null };
  }
  if (beneficiaryType === 'COOP') {
    const res = await tx.query<{ name_en: string }>(
      `SELECT name_en FROM harbour.coop_societies WHERE tenant_id = $1 AND society_id = $2 LIMIT 1`,
      [tenantId, entityId]
    );
    if (res.rows.length > 0) return { exists: true, displayName: res.rows[0]?.name_en ?? null };
    const accRes = await tx.query<{ name_en: string }>(
      `SELECT name_en FROM ledger.accounts WHERE tenant_id = $1 AND kind = 'COOP_SOCIETY_FUND' AND (owner_entity_id = $2 OR account_id = $2) LIMIT 1`,
      [tenantId, entityId]
    );
    return { exists: accRes.rows.length > 0, displayName: accRes.rows[0]?.name_en ?? null };
  }
  const hmsRes = await tx.query<{ name_en: string }>(
    `SELECT name_en FROM ledger.accounts WHERE tenant_id = $1 AND kind = 'HMS_FUND' AND (owner_entity_id = $2 OR account_id = $2) LIMIT 1`,
    [tenantId, entityId]
  );
  if (hmsRes.rows.length > 0) return { exists: true, displayName: hmsRes.rows[0]?.name_en ?? null };
  const tenantRes = await tx.query<{ name_en: string }>(
    `SELECT name_en FROM core.tenants WHERE tenant_id = $1 AND (tenant_id = $2 OR short_code = $2) LIMIT 1`,
    [tenantId, entityId]
  );
  return { exists: tenantRes.rows.length > 0, displayName: tenantRes.rows[0]?.name_en ?? null };
}

export async function listBeneficiaryBankAccountsForTenant(
  db: DbPort,
  tenantId: string,
  filters?: {
    beneficiaryType?: BeneficiaryType | undefined;
    beneficiaryEntityId?: string | undefined;
    includeInactive?: boolean | undefined;
  }
): Promise<ReadonlyArray<BeneficiaryBankAccountRow>> {
  const clauses: string[] = ['tenant_id = $1'];
  const params: unknown[] = [tenantId];
  if (filters?.beneficiaryType) {
    params.push(filters.beneficiaryType);
    clauses.push(`beneficiary_type = $${params.length}`);
  }
  if (filters?.beneficiaryEntityId) {
    params.push(filters.beneficiaryEntityId);
    clauses.push(`beneficiary_entity_id = $${params.length}`);
  }
  if (!filters?.includeInactive) clauses.push(`is_active = true AND verification_status <> 'ERASED'`);
  const res = await db.query<BeneficiaryBankAccountRow>(
    `SELECT ${BANK_ACCOUNT_COLS} FROM harbour.beneficiary_bank_accounts WHERE ${clauses.join(' AND ')} ORDER BY created_at DESC`,
    params
  );
  return res.rows;
}

export async function fetchBeneficiaryBankAccountByIdInTx(
  tx: DbPort,
  tenantId: string,
  bankAccountId: string,
  forUpdate = false
): Promise<BeneficiaryBankAccountRow | null> {
  const res = await tx.query<BeneficiaryBankAccountRow>(
    `SELECT ${BANK_ACCOUNT_COLS} FROM harbour.beneficiary_bank_accounts WHERE tenant_id = $1 AND bank_account_id = $2 ${forUpdate ? 'FOR UPDATE' : ''}`,
    [tenantId, bankAccountId]
  );
  return res.rows[0] ?? null;
}

export async function fetchActiveVerifiedBankAccountInTx(
  tx: DbPort,
  tenantId: string,
  beneficiaryType: BeneficiaryType,
  beneficiaryEntityId: string
): Promise<BeneficiaryBankAccountRow | null> {
  const res = await tx.query<BeneficiaryBankAccountRow>(
    `SELECT ${BANK_ACCOUNT_COLS} FROM harbour.beneficiary_bank_accounts
     WHERE tenant_id = $1 AND beneficiary_type = $2 AND beneficiary_entity_id = $3
       AND is_active = true AND verification_status = 'VERIFIED'
     ORDER BY verified_at DESC LIMIT 1`,
    [tenantId, beneficiaryType, beneficiaryEntityId]
  );
  return res.rows[0] ?? null;
}

export async function deactivatePreviousBankAccountsInTx(
  tx: DbPort,
  tenantId: string,
  beneficiaryType: BeneficiaryType,
  beneficiaryEntityId: string,
  nowIso: string
): Promise<void> {
  await tx.query(
    `UPDATE harbour.beneficiary_bank_accounts SET is_active = false, updated_at = $4
     WHERE tenant_id = $1 AND beneficiary_type = $2 AND beneficiary_entity_id = $3 AND is_active = true`,
    [tenantId, beneficiaryType, beneficiaryEntityId, nowIso]
  );
}

export async function insertBeneficiaryBankAccountInTx(
  tx: DbPort,
  params: {
    bankAccountId: string; tenantId: string; beneficiaryType: BeneficiaryType; beneficiaryEntityId: string;
    holderName: string; ifscCode: string; accountNumberCiphertext: string; accountNumberMasked: string;
    accountNumberHash: string; bankName: string | null; branchName: string | null; createdByUserId: string; nowIso: string;
  }
): Promise<void> {
  await tx.query(
    `INSERT INTO harbour.beneficiary_bank_accounts (
      bank_account_id, tenant_id, beneficiary_type, beneficiary_entity_id,
      holder_name, ifsc_code, account_number_ciphertext, account_number_masked,
      account_number_hash, bank_name, branch_name, verification_status,
      is_active, created_by_user_id, created_at, updated_at
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'PENDING', true, $12, $13, $13)`,
    [
      params.bankAccountId, params.tenantId, params.beneficiaryType, params.beneficiaryEntityId,
      params.holderName, params.ifscCode, params.accountNumberCiphertext, params.accountNumberMasked,
      params.accountNumberHash, params.bankName, params.branchName, params.createdByUserId, params.nowIso,
    ]
  );
}

export async function updateBankAccountPennyDropResultInTx(
  tx: DbPort,
  params: { tenantId: string; bankAccountId: string; status: 'VERIFIED' | 'FAILED' | 'PENDING'; providerRef: string; notes: string | null; verifiedAt: string | null; nowIso: string }
): Promise<void> {
  await tx.query(
    `UPDATE harbour.beneficiary_bank_accounts
     SET verification_status = $1, verification_method = 'PENNY_DROP', provider_validation_ref = $2,
         verification_notes = $3, verified_at = $4, updated_at = $5
     WHERE tenant_id = $6 AND bank_account_id = $7`,
    [params.status, params.providerRef, params.notes, params.verifiedAt, params.nowIso, params.tenantId, params.bankAccountId]
  );
}

export async function updateBankAccountManualStep1InTx(
  tx: DbPort,
  params: { tenantId: string; bankAccountId: string; operatorUserId: string; notes: string; nowIso: string }
): Promise<void> {
  await tx.query(
    `UPDATE harbour.beneficiary_bank_accounts
     SET verification_status = 'PENDING_SECOND_APPROVAL', verification_method = 'DUAL_OPERATOR_MANUAL',
         primary_verified_by_user_id = $1, primary_verified_at = $2,
         secondary_verified_by_user_id = NULL, secondary_verified_at = NULL,
         verification_notes = $3, updated_at = $2
     WHERE tenant_id = $4 AND bank_account_id = $5`,
    [params.operatorUserId, params.nowIso, params.notes, params.tenantId, params.bankAccountId]
  );
}

export async function updateBankAccountManualStep2InTx(
  tx: DbPort,
  params: { tenantId: string; bankAccountId: string; operatorUserId: string; notes: string; nowIso: string }
): Promise<void> {
  await tx.query(
    `UPDATE harbour.beneficiary_bank_accounts
     SET verification_status = 'VERIFIED', verification_method = 'DUAL_OPERATOR_MANUAL',
         secondary_verified_by_user_id = $1, secondary_verified_at = $2,
         verified_at = $2, verification_notes = $3, updated_at = $2
     WHERE tenant_id = $4 AND bank_account_id = $5`,
    [params.operatorUserId, params.nowIso, params.notes, params.tenantId, params.bankAccountId]
  );
}

export async function deactivateBankAccountInTx(tx: DbPort, tenantId: string, bankAccountId: string, nowIso: string): Promise<void> {
  await tx.query(
    `UPDATE harbour.beneficiary_bank_accounts SET is_active = false, updated_at = $3 WHERE tenant_id = $1 AND bank_account_id = $2`,
    [tenantId, bankAccountId, nowIso]
  );
}

export async function fetchBuyerForPaymentIntentInTx(tx: DbPort, tenantId: string, buyerId: string, forUpdate = false) {
  const res = await tx.query<{
    buyer_id: string; buyer_name: string; paddle_no: number;
    escrow_balance_paise: string; unsettled_payables_paise: string; receivable_account_id: string;
  }>(
    `SELECT buyer_id, buyer_name, paddle_no, escrow_balance_paise::text AS escrow_balance_paise,
            unsettled_payables_paise::text AS unsettled_payables_paise, receivable_account_id
     FROM harbour.buyers WHERE tenant_id = $1 AND buyer_id = $2 ${forUpdate ? 'FOR UPDATE' : ''}`,
    [tenantId, buyerId]
  );
  return res.rows[0] ?? null;
}

export async function insertPaymentIntentInTx(
  tx: DbPort,
  params: {
    intentId: string; tenantId: string; buyerId: string; provider: string; providerReference: string;
    channel: 'UPI_QR' | 'PAYMENT_LINK' | 'VIRTUAL_ACCOUNT'; amountPaise: string;
    paymentUrl: string | null; upiIntentUri: string | null; virtualAccountNumber: string | null;
    virtualAccountIfsc: string | null; expiresAt: string | null; createdByUserId: string; nowIso: string;
  }
): Promise<void> {
  await tx.query(
    `INSERT INTO payments.payment_intents (
      intent_id, tenant_id, buyer_id, provider, provider_reference, channel,
      amount_paise, currency, status, payment_url, upi_intent_uri,
      virtual_account_number, virtual_account_ifsc, expires_at,
      created_by_user_id, created_at, updated_at
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'INR', 'PENDING', $8, $9, $10, $11, $12, $13, $14, $14)`,
    [
      params.intentId, params.tenantId, params.buyerId, params.provider, params.providerReference,
      params.channel, params.amountPaise, params.paymentUrl, params.upiIntentUri,
      params.virtualAccountNumber, params.virtualAccountIfsc, params.expiresAt,
      params.createdByUserId, params.nowIso,
    ]
  );
}

export async function listPaymentIntentsForBuyer(db: DbPort, tenantId: string, buyerId: string): Promise<ReadonlyArray<PaymentIntentRow>> {
  const res = await db.query<PaymentIntentRow>(
    `SELECT ${PAYMENT_INTENT_COLS} FROM payments.payment_intents WHERE tenant_id = $1 AND buyer_id = $2 ORDER BY created_at DESC LIMIT 50`,
    [tenantId, buyerId]
  );
  return res.rows;
}

export async function findPaymentIntentByProviderRefPlatformInTx(
  platformTx: DbPort,
  provider: string,
  providerReference: string
): Promise<PaymentIntentRow | null> {
  const res = await platformTx.query<PaymentIntentRow>(
    `SELECT ${PAYMENT_INTENT_COLS} FROM payments.payment_intents WHERE provider = $1 AND (provider_reference = $2 OR intent_id = $2) LIMIT 1`,
    [provider, providerReference]
  );
  return res.rows[0] ?? null;
}

export async function lockPaymentIntentByIdInTx(tx: DbPort, tenantId: string, intentId: string): Promise<PaymentIntentRow | null> {
  const res = await tx.query<PaymentIntentRow>(
    `SELECT ${PAYMENT_INTENT_COLS} FROM payments.payment_intents WHERE tenant_id = $1 AND intent_id = $2 FOR UPDATE`,
    [tenantId, intentId]
  );
  return res.rows[0] ?? null;
}

export async function findWebhookEventInTx(tx: DbPort, tenantId: string, provider: string, providerEventId: string) {
  const res = await tx.query<{ webhook_event_id: string; intent_id: string | null; processing_status: string; processed_at: string }>(
    `SELECT webhook_event_id, intent_id, processing_status, processed_at::text AS processed_at
     FROM payments.webhook_events WHERE tenant_id = $1 AND provider = $2 AND provider_event_id = $3 LIMIT 1`,
    [tenantId, provider, providerEventId]
  );
  return res.rows[0] ?? null;
}

export async function insertWebhookEventInTx(
  tx: DbPort,
  params: {
    webhookEventId: string; tenantId: string; provider: string; providerEventId: string;
    eventType: string; intentId: string | null; payloadHash: string;
    processingStatus: 'PROCESSED' | 'IGNORED' | 'FAILED'; nowIso: string;
  }
): Promise<void> {
  await tx.query(
    `INSERT INTO payments.webhook_events (
      webhook_event_id, tenant_id, provider, provider_event_id, event_type,
      intent_id, payload_hash, processing_status, processed_at
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [
      params.webhookEventId, params.tenantId, params.provider, params.providerEventId,
      params.eventType, params.intentId, params.payloadHash, params.processingStatus, params.nowIso,
    ]
  );
}

export async function resolveOrCreateBankClearingAccountInPaymentsTx(tx: DbPort, tenantId: string): Promise<string> {
  const res = await tx.query<{ account_id: string }>(
    `SELECT account_id FROM ledger.accounts WHERE tenant_id = $1 AND kind = 'BANK_CLEARING' ORDER BY account_id ASC LIMIT 1`,
    [tenantId]
  );
  if (res.rows[0]?.account_id) return res.rows[0].account_id;
  const fallbackId = `ACC-BANK-${tenantId}`;
  await tx.query(
    `INSERT INTO ledger.accounts (account_id, tenant_id, kind, code, name_en, owner_entity_id, balance_paise)
     VALUES ($1, $2, 'BANK_CLEARING', '1100-BANK', 'HMS Nodal Bank Clearing Account', $2, 0)
     ON CONFLICT (account_id) DO NOTHING`,
    [fallbackId, tenantId]
  );
  return fallbackId;
}

export async function creditBuyerAndFinalizeIntentInTx(
  tx: DbPort,
  params: {
    tenantId: string; buyerId: string; intentId: string; newEscrowPaise: string; newUnsettledPaise: string;
    receiptId: string; amountPaise: string; referenceNo: string; idempotencyKey: string;
    journalId: string; providerPaymentId: string | null; providerUtr: string | null; nowIso: string;
  }
): Promise<void> {
  await tx.query(
    `UPDATE harbour.buyers SET escrow_balance_paise = $1, unsettled_payables_paise = $2 WHERE tenant_id = $3 AND buyer_id = $4`,
    [params.newEscrowPaise, params.newUnsettledPaise, params.tenantId, params.buyerId]
  );
  await tx.query(
    `INSERT INTO ledger.buyer_receipts (
      receipt_id, tenant_id, buyer_id, amount_paise, payment_reference,
      idempotency_key, journal_id, recorded_by_user_id, created_at
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'SYSTEM-PAYMENTS-WEBHOOK', $8)`,
    [
      params.receiptId, params.tenantId, params.buyerId, params.amountPaise,
      params.referenceNo, params.idempotencyKey, params.journalId, params.nowIso,
    ]
  );
  await tx.query(
    `UPDATE payments.payment_intents
     SET status = 'CAPTURED', provider_payment_id = $1, provider_utr = $2,
         receipt_id = $3, journal_id = $4, captured_at = $5, updated_at = $5
     WHERE tenant_id = $6 AND intent_id = $7`,
    [params.providerPaymentId, params.providerUtr, params.receiptId, params.journalId, params.nowIso, params.tenantId, params.intentId]
  );
}

export async function updatePaymentIntentTerminalFailureInTx(
  tx: DbPort,
  params: { tenantId: string; intentId: string; status: 'FAILED' | 'EXPIRED'; failureReason: string; nowIso: string }
): Promise<void> {
  await tx.query(
    `UPDATE payments.payment_intents SET status = $1, failure_reason = $2, updated_at = $3
     WHERE tenant_id = $4 AND intent_id = $5 AND status = 'PENDING'`,
    [params.status, params.failureReason, params.nowIso, params.tenantId, params.intentId]
  );
}

export async function listPendingPaymentIntentsOlderThanPlatformInTx(
  platformTx: DbPort,
  cutoffIso: string,
  limit = 50
): Promise<ReadonlyArray<PaymentIntentRow>> {
  const res = await platformTx.query<PaymentIntentRow>(
    `SELECT ${PAYMENT_INTENT_COLS} FROM payments.payment_intents WHERE status = 'PENDING' AND created_at <= $1 ORDER BY created_at ASC LIMIT $2`,
    [cutoffIso, limit]
  );
  return res.rows;
}
