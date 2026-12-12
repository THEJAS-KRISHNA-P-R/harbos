import crypto from 'node:crypto';
import { auditInTx, type DbPort } from '@server/ports/db.ts';
import { config } from '@server/config.ts';
import { AppError } from '@server/platform/errors.ts';
import {
  computeSensitiveBlindIndex,
  decryptSensitiveValue,
  encryptSensitiveValue,
} from '@server/platform/crypto-envelope.ts';
import { getBankVerificationPort } from '@server/platform/providers.ts';
import {
  maskBankAccountNumber,
  normalizeAndValidateAccountNumber,
  normalizeAndValidateIfsc,
  type BeneficiaryType,
} from '@shared/domain/bank-account.ts';
import {
  deactivateBankAccountInTx,
  deactivatePreviousBankAccountsInTx,
  fetchActiveVerifiedBankAccountInTx,
  fetchBeneficiaryBankAccountByIdInTx,
  insertBeneficiaryBankAccountInTx,
  listBeneficiaryBankAccountsForTenant,
  updateBankAccountManualStep1InTx,
  updateBankAccountManualStep2InTx,
  updateBankAccountPennyDropResultInTx,
  verifyBeneficiaryEntityExistsInTx,
  type BeneficiaryBankAccountRow,
} from './repo.ts';

export interface MaskedBeneficiaryBankAccountView {
  readonly bankAccountId: string;
  readonly tenantId: string;
  readonly beneficiaryType: BeneficiaryType;
  readonly beneficiaryEntityId: string;
  readonly holderName: string;
  readonly ifscCode: string;
  readonly accountNumberMasked: string;
  readonly bankName: string | null;
  readonly branchName: string | null;
  readonly verificationStatus: BeneficiaryBankAccountRow['verification_status'];
  readonly verificationMethod: BeneficiaryBankAccountRow['verification_method'];
  readonly verifiedAt: string | null;
  readonly providerValidationRef: string | null;
  readonly primaryVerifiedByUserId: string | null;
  readonly primaryVerifiedAt: string | null;
  readonly secondaryVerifiedByUserId: string | null;
  readonly secondaryVerifiedAt: string | null;
  readonly verificationNotes: string | null;
  readonly isActive: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export function toMaskedBankAccountView(
  row: BeneficiaryBankAccountRow
): MaskedBeneficiaryBankAccountView {
  return {
    bankAccountId: row.bank_account_id,
    tenantId: row.tenant_id,
    beneficiaryType: row.beneficiary_type,
    beneficiaryEntityId: row.beneficiary_entity_id,
    holderName: row.holder_name,
    ifscCode: row.ifsc_code,
    accountNumberMasked: row.account_number_masked,
    bankName: row.bank_name,
    branchName: row.branch_name,
    verificationStatus: row.verification_status,
    verificationMethod: row.verification_method,
    verifiedAt: row.verified_at,
    providerValidationRef: row.provider_validation_ref,
    primaryVerifiedByUserId: row.primary_verified_by_user_id,
    primaryVerifiedAt: row.primary_verified_at,
    secondaryVerifiedByUserId: row.secondary_verified_by_user_id,
    secondaryVerifiedAt: row.secondary_verified_at,
    verificationNotes: row.verification_notes,
    isActive: row.is_active,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function buildBankAccountAad(tenantId: string, bankAccountId: string): string {
  return `${tenantId}:${bankAccountId}`;
}

export async function listBeneficiaryBankAccounts(
  db: DbPort,
  params: {
    tenantId: string;
    beneficiaryType?: BeneficiaryType | undefined;
    beneficiaryEntityId?: string | undefined;
    includeInactive?: boolean | undefined;
  }
): Promise<ReadonlyArray<MaskedBeneficiaryBankAccountView>> {
  const rows = await listBeneficiaryBankAccountsForTenant(db, params.tenantId, {
    beneficiaryType: params.beneficiaryType,
    beneficiaryEntityId: params.beneficiaryEntityId,
    includeInactive: params.includeInactive,
  });
  return rows.map(toMaskedBankAccountView);
}

export async function registerBeneficiaryBankAccount(
  db: DbPort,
  params: {
    tenantId: string;
    actorUserId: string;
    actorRole: string;
    beneficiaryType: BeneficiaryType;
    beneficiaryEntityId: string;
    holderName: string;
    ifscCode: string;
    accountNumber: string;
    bankName?: string | undefined;
    branchName?: string | undefined;
  }
): Promise<MaskedBeneficiaryBankAccountView> {
  const ifscCheck = normalizeAndValidateIfsc(params.ifscCode);
  if (!ifscCheck.valid) {
    throw new AppError('INVALID_IFSC', ifscCheck.reason, 400);
  }
  const acctCheck = normalizeAndValidateAccountNumber(params.accountNumber);
  if (!acctCheck.valid) {
    throw new AppError('INVALID_ACCOUNT_NUMBER', acctCheck.reason, 400);
  }
  const holderName = params.holderName.trim();
  if (holderName.length < 2) {
    throw new AppError('VALIDATION_ERROR', 'Account holder name must be at least 2 characters.', 400);
  }

  return db.transaction(async (tx) => {
    const entity = await verifyBeneficiaryEntityExistsInTx(
      tx,
      params.tenantId,
      params.beneficiaryType,
      params.beneficiaryEntityId.trim()
    );
    if (!entity.exists) {
      throw new AppError(
        'NOT_FOUND',
        `${params.beneficiaryType} beneficiary "${params.beneficiaryEntityId}" not found in this harbour.`,
        404
      );
    }

    const nowIso = new Date().toISOString();
    const bankAccountId = `BNK-${crypto.randomUUID()}`;
    const aad = buildBankAccountAad(params.tenantId, bankAccountId);
    const ciphertext = encryptSensitiveValue(
      acctCheck.normalized,
      config.APP_ENCRYPTION_KEY,
      aad
    );
    const masked = maskBankAccountNumber(acctCheck.normalized);
    const blindHash = computeSensitiveBlindIndex(
      `${ifscCheck.normalized}:${acctCheck.normalized}`,
      config.APP_ENCRYPTION_KEY
    );

    await deactivatePreviousBankAccountsInTx(
      tx,
      params.tenantId,
      params.beneficiaryType,
      params.beneficiaryEntityId.trim(),
      nowIso
    );

    await insertBeneficiaryBankAccountInTx(tx, {
      bankAccountId,
      tenantId: params.tenantId,
      beneficiaryType: params.beneficiaryType,
      beneficiaryEntityId: params.beneficiaryEntityId.trim(),
      holderName,
      ifscCode: ifscCheck.normalized,
      accountNumberCiphertext: ciphertext,
      accountNumberMasked: masked,
      accountNumberHash: blindHash,
      bankName: params.bankName?.trim() || null,
      branchName: params.branchName?.trim() || null,
      createdByUserId: params.actorUserId,
      nowIso,
    });

    await auditInTx(tx, {
      tenantId: params.tenantId,
      actorUserId: params.actorUserId,
      actorRole: params.actorRole,
      actionCode: 'BENEFICIARY_BANK_ACCOUNT_CREATED',
      targetType: 'BENEFICIARY_BANK_ACCOUNT',
      targetId: bankAccountId,
      details: {
        beneficiaryType: params.beneficiaryType,
        beneficiaryEntityId: params.beneficiaryEntityId.trim(),
        ifscCode: ifscCheck.normalized,
        accountNumberMasked: masked,
      },
    });

    const created = await fetchBeneficiaryBankAccountByIdInTx(
      tx,
      params.tenantId,
      bankAccountId
    );
    return toMaskedBankAccountView(created!);
  });
}

export async function verifyBankAccountViaPennyDrop(
  db: DbPort,
  params: {
    tenantId: string;
    actorUserId: string;
    actorRole: string;
    bankAccountId: string;
  }
): Promise<MaskedBeneficiaryBankAccountView> {
  // Fetch & decrypt inside a read step, execute network call outside DB lock, then persist result.
  const target = await fetchBeneficiaryBankAccountByIdInTx(
    db,
    params.tenantId,
    params.bankAccountId
  );
  if (!target || !target.is_active || target.verification_status === 'ERASED') {
    throw new AppError('NOT_FOUND', `Active beneficiary bank account "${params.bankAccountId}" not found.`, 404);
  }
  if (target.verification_status === 'VERIFIED') {
    return toMaskedBankAccountView(target);
  }

  const plaintextAccount = decryptSensitiveValue(
    target.account_number_ciphertext,
    config.APP_ENCRYPTION_KEY,
    buildBankAccountAad(params.tenantId, target.bank_account_id)
  );

  const port = getBankVerificationPort();
  const verification = await port.verifyBankAccountPennyDrop({
    tenantId: params.tenantId,
    bankAccountId: target.bank_account_id,
    holderName: target.holder_name,
    ifscCode: target.ifsc_code,
    accountNumber: plaintextAccount,
  });

  return db.transaction(async (tx) => {
    const locked = await fetchBeneficiaryBankAccountByIdInTx(
      tx,
      params.tenantId,
      params.bankAccountId,
      true
    );
    if (!locked || !locked.is_active || locked.verification_status === 'ERASED') {
      throw new AppError('NOT_FOUND', `Beneficiary bank account "${params.bankAccountId}" not found.`, 404);
    }

    const nowIso = new Date().toISOString();
    const notes =
      verification.status === 'VERIFIED'
        ? `Penny-drop verified via ${port.providerName}${verification.registeredName ? ` (registered name: ${verification.registeredName})` : ''}`
        : verification.failureReason ?? `Penny-drop returned status ${verification.status}`;

    await updateBankAccountPennyDropResultInTx(tx, {
      tenantId: params.tenantId,
      bankAccountId: locked.bank_account_id,
      status: verification.status,
      providerRef: verification.providerRef,
      notes,
      verifiedAt: verification.status === 'VERIFIED' ? nowIso : null,
      nowIso,
    });

    await auditInTx(tx, {
      tenantId: params.tenantId,
      actorUserId: params.actorUserId,
      actorRole: params.actorRole,
      actionCode:
        verification.status === 'VERIFIED'
          ? 'BENEFICIARY_BANK_PENNY_DROP_VERIFIED'
          : 'BENEFICIARY_BANK_PENNY_DROP_FAILED',
      targetType: 'BENEFICIARY_BANK_ACCOUNT',
      targetId: locked.bank_account_id,
      details: {
        provider: port.providerName,
        providerRef: verification.providerRef,
        status: verification.status,
        registeredName: verification.registeredName,
        failureReason: verification.failureReason,
        accountNumberMasked: locked.account_number_masked,
      },
    });

    const updated = await fetchBeneficiaryBankAccountByIdInTx(
      tx,
      params.tenantId,
      locked.bank_account_id
    );
    return toMaskedBankAccountView(updated!);
  });
}

/**
 * Dual-operator manual bank verification fallback:
 * - Operator 1 moves PENDING/FAILED -> PENDING_SECOND_APPROVAL
 * - Operator 2 (strictly different user_id) moves PENDING_SECOND_APPROVAL -> VERIFIED
 * Both steps are written to core.audit_logs.
 */
export async function verifyBankAccountManuallyDualOperator(
  db: DbPort,
  params: {
    tenantId: string;
    actorUserId: string;
    actorRole: string;
    bankAccountId: string;
    verificationNote: string;
  }
): Promise<MaskedBeneficiaryBankAccountView> {
  const note = params.verificationNote.trim();
  if (note.length < 4) {
    throw new AppError(
      'VALIDATION_ERROR',
      'Verification note (e.g. cancelled cheque / passbook ref) must be at least 4 characters.',
      400
    );
  }

  return db.transaction(async (tx) => {
    const locked = await fetchBeneficiaryBankAccountByIdInTx(
      tx,
      params.tenantId,
      params.bankAccountId,
      true
    );
    if (!locked || !locked.is_active || locked.verification_status === 'ERASED') {
      throw new AppError('NOT_FOUND', `Active beneficiary bank account "${params.bankAccountId}" not found.`, 404);
    }
    if (locked.verification_status === 'VERIFIED') {
      return toMaskedBankAccountView(locked);
    }

    const nowIso = new Date().toISOString();

    if (locked.verification_status === 'PENDING_SECOND_APPROVAL') {
      if (locked.primary_verified_by_user_id === params.actorUserId) {
        throw new AppError(
          'DUAL_OPERATOR_REQUIRED',
          'A different second operator must confirm manual bank verification (self-approval is forbidden).',
          403
        );
      }

      const combinedNotes = `${locked.verification_notes ?? ''} | Key2: ${note}`.trim();
      await updateBankAccountManualStep2InTx(tx, {
        tenantId: params.tenantId,
        bankAccountId: locked.bank_account_id,
        operatorUserId: params.actorUserId,
        notes: combinedNotes,
        nowIso,
      });

      await auditInTx(tx, {
        tenantId: params.tenantId,
        actorUserId: params.actorUserId,
        actorRole: params.actorRole,
        actionCode: 'BENEFICIARY_BANK_MANUAL_VERIFY_KEY2',
        targetType: 'BENEFICIARY_BANK_ACCOUNT',
        targetId: locked.bank_account_id,
        details: {
          primaryOperatorUserId: locked.primary_verified_by_user_id,
          secondaryOperatorUserId: params.actorUserId,
          note,
          accountNumberMasked: locked.account_number_masked,
        },
      });
    } else {
      await updateBankAccountManualStep1InTx(tx, {
        tenantId: params.tenantId,
        bankAccountId: locked.bank_account_id,
        operatorUserId: params.actorUserId,
        notes: `Key1: ${note}`,
        nowIso,
      });

      await auditInTx(tx, {
        tenantId: params.tenantId,
        actorUserId: params.actorUserId,
        actorRole: params.actorRole,
        actionCode: 'BENEFICIARY_BANK_MANUAL_VERIFY_KEY1',
        targetType: 'BENEFICIARY_BANK_ACCOUNT',
        targetId: locked.bank_account_id,
        details: {
          primaryOperatorUserId: params.actorUserId,
          note,
          accountNumberMasked: locked.account_number_masked,
        },
      });
    }

    const updated = await fetchBeneficiaryBankAccountByIdInTx(
      tx,
      params.tenantId,
      locked.bank_account_id
    );
    return toMaskedBankAccountView(updated!);
  });
}

export async function deactivateBeneficiaryBankAccount(
  db: DbPort,
  params: {
    tenantId: string;
    actorUserId: string;
    actorRole: string;
    bankAccountId: string;
  }
): Promise<{ deactivated: true; bankAccountId: string }> {
  return db.transaction(async (tx) => {
    const locked = await fetchBeneficiaryBankAccountByIdInTx(
      tx,
      params.tenantId,
      params.bankAccountId,
      true
    );
    if (!locked) {
      throw new AppError('NOT_FOUND', `Beneficiary bank account "${params.bankAccountId}" not found.`, 404);
    }
    const nowIso = new Date().toISOString();
    await deactivateBankAccountInTx(tx, params.tenantId, locked.bank_account_id, nowIso);
    await auditInTx(tx, {
      tenantId: params.tenantId,
      actorUserId: params.actorUserId,
      actorRole: params.actorRole,
      actionCode: 'BENEFICIARY_BANK_ACCOUNT_DEACTIVATED',
      targetType: 'BENEFICIARY_BANK_ACCOUNT',
      targetId: locked.bank_account_id,
      details: {
        beneficiaryType: locked.beneficiary_type,
        beneficiaryEntityId: locked.beneficiary_entity_id,
        accountNumberMasked: locked.account_number_masked,
      },
    });
    return { deactivated: true, bankAccountId: locked.bank_account_id };
  });
}

export interface VerifiedDecryptedBankAccount {
  readonly bankAccountId: string;
  readonly beneficiaryType: BeneficiaryType;
  readonly beneficiaryEntityId: string;
  readonly holderName: string;
  readonly ifscCode: string;
  readonly accountNumberPlaintext: string;
  readonly accountNumberMasked: string;
}

/**
 * Server-side ONLY: resolves a verified bank account for payout batch creation
 * or server-side bank payout file generation. Never expose plaintext to API JSON responses.
 */
export async function resolveVerifiedBankAccountForPayoutInTx(
  tx: DbPort,
  tenantId: string,
  beneficiaryType: BeneficiaryType,
  beneficiaryEntityId: string
): Promise<VerifiedDecryptedBankAccount | null> {
  const row = await fetchActiveVerifiedBankAccountInTx(
    tx,
    tenantId,
    beneficiaryType,
    beneficiaryEntityId
  );
  if (!row) return null;
  const plaintext = decryptSensitiveValue(
    row.account_number_ciphertext,
    config.APP_ENCRYPTION_KEY,
    buildBankAccountAad(tenantId, row.bank_account_id)
  );
  return {
    bankAccountId: row.bank_account_id,
    beneficiaryType: row.beneficiary_type,
    beneficiaryEntityId: row.beneficiary_entity_id,
    holderName: row.holder_name,
    ifscCode: row.ifsc_code,
    accountNumberPlaintext: plaintext,
    accountNumberMasked: row.account_number_masked,
  };
}

export async function decryptVerifiedBankAccountByIdInTx(
  tx: DbPort,
  tenantId: string,
  bankAccountId: string
): Promise<VerifiedDecryptedBankAccount | null> {
  const row = await fetchBeneficiaryBankAccountByIdInTx(tx, tenantId, bankAccountId);
  if (!row || row.verification_status !== 'VERIFIED' || row.erased_at) return null;
  const plaintext = decryptSensitiveValue(
    row.account_number_ciphertext,
    config.APP_ENCRYPTION_KEY,
    buildBankAccountAad(tenantId, row.bank_account_id)
  );
  return {
    bankAccountId: row.bank_account_id,
    beneficiaryType: row.beneficiary_type,
    beneficiaryEntityId: row.beneficiary_entity_id,
    holderName: row.holder_name,
    ifscCode: row.ifsc_code,
    accountNumberPlaintext: plaintext,
    accountNumberMasked: row.account_number_masked,
  };
}
