import crypto from 'node:crypto';
import { auditInTx, withPlatform, type DbPort } from '@server/ports/db.ts';
import { AppError } from '@server/platform/errors.ts';
import { hashSupervisorPin } from '@server/platform/auth.ts';
import { GENESIS_PREV_HASH } from '@shared/domain/ledger-hash.ts';
import { ACT_16_2021_CITATIONS } from '@shared/contracts/statute.ts';
import { businessDate } from '@shared/domain/business-date.ts';
import {
  findExistingSuperAdminsPlatformInTx,
  findFirstTenantIdPlatformInTx,
  findTenantByIdPlatformInTx,
  findUserByPhonePlatformInTx,
  insertHonestTenantInTx,
  insertTenantUserInTx,
  resolveUniqueShortCodeInTx,
} from './repo.ts';

const E164_PHONE_RE = /^\+[1-9]\d{7,14}$/;
export const PLATFORM_ROOT_TENANT_ID = 'platform-root';

export interface AdminBootstrapInput {
  readonly phoneE164: string;
  readonly fullName: string;
  readonly forceAdditional?: boolean | undefined;
  readonly tenantId?: string | undefined;
}

export interface AdminBootstrapResult {
  readonly created: boolean;
  readonly idempotentReplay: boolean;
  readonly userId: string;
  readonly tenantId: string;
  readonly phoneE164: string;
  readonly fullName: string;
  readonly auditId: string | null;
  readonly createdPlatformTenant: boolean;
}

export function parseAdminBootstrapArgs(
  argv: ReadonlyArray<string>
): AdminBootstrapInput {
  let phone = '';
  let name = '';
  let tenantId: string | undefined;
  let forceAdditional = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? '';
    if (arg === '--force-additional') {
      forceAdditional = true;
    } else if (arg === '--phone') {
      phone = String(argv[++i] ?? '').trim();
    } else if (arg.startsWith('--phone=')) {
      phone = arg.slice('--phone='.length).trim();
    } else if (arg === '--name') {
      name = String(argv[++i] ?? '').trim();
    } else if (arg.startsWith('--name=')) {
      name = arg.slice('--name='.length).trim();
    } else if (arg === '--tenant-id') {
      tenantId = String(argv[++i] ?? '').trim() || undefined;
    } else if (arg.startsWith('--tenant-id=')) {
      tenantId = arg.slice('--tenant-id='.length).trim() || undefined;
    } else if (arg === '--') {
      continue;
    } else if (arg.startsWith('-')) {
      throw new AppError(
        'VALIDATION_ERROR',
        `Unknown flag "${arg}". Usage: npm run admin:bootstrap -- --phone +91XXXXXXXXXX --name "Full Name" [--force-additional]`,
        400
      );
    }
  }

  if (!E164_PHONE_RE.test(phone)) {
    throw new AppError(
      'VALIDATION_ERROR',
      'Invalid or missing --phone. Provide a valid E.164 mobile number (e.g. +919847000001).',
      400
    );
  }
  if (name.length < 2 || name.length > 120) {
    throw new AppError(
      'VALIDATION_ERROR',
      'Invalid or missing --name. Provide a full name between 2 and 120 characters.',
      400
    );
  }

  return {
    phoneE164: phone,
    fullName: name,
    forceAdditional,
    tenantId,
  };
}

/**
 * Bootstraps the first (or an explicitly forced additional) SUPER_ADMIN using the platform DB role.
 * - Idempotent when re-run for an already-bootstrapped SUPER_ADMIN phone number.
 * - Refuses to create a second SUPER_ADMIN unless `forceAdditional: true` is passed.
 * - Provisions the initial `platform-root` system tenant automatically if the database has no tenants yet.
 * - Writes an immutable `SUPER_ADMIN_BOOTSTRAPPED` audit entry inside the same transaction.
 */
export async function bootstrapSuperAdmin(
  platformDb: DbPort,
  input: AdminBootstrapInput
): Promise<AdminBootstrapResult> {
  const phoneE164 = input.phoneE164.trim();
  const fullName = input.fullName.trim();
  const forceAdditional = Boolean(input.forceAdditional);

  if (!E164_PHONE_RE.test(phoneE164)) {
    throw new AppError(
      'VALIDATION_ERROR',
      'Invalid E.164 phone number (expected format like +919847000001).',
      400
    );
  }
  if (fullName.length < 2 || fullName.length > 120) {
    throw new AppError(
      'VALIDATION_ERROR',
      'Full name must be between 2 and 120 characters.',
      400
    );
  }

  return withPlatform(platformDb, async (tx) => {
    const existingSuperAdmins = await findExistingSuperAdminsPlatformInTx(tx);
    const exactExisting = existingSuperAdmins.find(
      (u) => u.phone_e164 === phoneE164
    );
    if (exactExisting) {
      return {
        created: false,
        idempotentReplay: true,
        userId: exactExisting.user_id,
        tenantId: exactExisting.tenant_id,
        phoneE164: exactExisting.phone_e164,
        fullName: exactExisting.full_name,
        auditId: null,
        createdPlatformTenant: false,
      };
    }

    if (existingSuperAdmins.length > 0 && !forceAdditional) {
      throw new AppError(
        'CONFLICT',
        `A SUPER_ADMIN already exists (${existingSuperAdmins.length} found). Pass --force-additional to bootstrap another SUPER_ADMIN.`,
        409
      );
    }

    const existingPhoneUser = await findUserByPhonePlatformInTx(tx, phoneE164);
    if (existingPhoneUser) {
      throw new AppError(
        'CONFLICT',
        `Phone ${phoneE164} is already registered to ${existingPhoneUser.role} (${existingPhoneUser.user_id}).`,
        409
      );
    }

    let resolvedTenantId: string | null = null;
    let createdPlatformTenant = false;

    if (input.tenantId) {
      resolvedTenantId = await findTenantByIdPlatformInTx(tx, input.tenantId);
      if (!resolvedTenantId) {
        throw new AppError(
          'NOT_FOUND',
          `Requested tenant "${input.tenantId}" does not exist.`,
          404
        );
      }
    } else {
      resolvedTenantId = await findFirstTenantIdPlatformInTx(tx);
      if (!resolvedTenantId) {
        const slug = PLATFORM_ROOT_TENANT_ID;
        const shortCode = await resolveUniqueShortCodeInTx(tx, 'PLT');
        await insertHonestTenantInTx(tx, {
          tenantId: PLATFORM_ROOT_TENANT_ID,
          slug,
          shortCode,
          nameEn: 'HarbourOS Platform Administration',
          nameMl: 'ഹാർബർഒഎസ് പ്ലാറ്റ്ഫോം അഡ്മിനിസ്ട്രേഷൻ',
          preset: 'KERALA_HARBOUR',
          floorEnforcement: 'WARN',
          policyId: 'POL-PLATFORM-ROOT-V1',
          hmsAcc: 'ACC-HMS-platform-root',
          coopAcc: 'ACC-COOP-platform-root',
          revAcc: 'ACC-REV-platform-root',
          gstAcc: 'ACC-GST-platform-root',
          bankAcc: 'ACC-BANK-platform-root',
          auctBps: 2000,
          hmsBps: 2000,
          bonusBps: 4000,
          coopBps: 2000,
          legalBasisRef: ACT_16_2021_CITATIONS.HARBOUR_SPLIT_LABEL,
          effectiveFromDate: businessDate(new Date()),
          genesisHash: GENESIS_PREV_HASH,
        });
        resolvedTenantId = PLATFORM_ROOT_TENANT_ID;
        createdPlatformTenant = true;
      }
    }

    const userId = `USR-SADM-${crypto.randomUUID().slice(0, 10).toUpperCase()}`;
    const generatedPin = String(crypto.randomInt(100000, 999999));
    const pinHash = hashSupervisorPin(generatedPin);

    await insertTenantUserInTx(tx, {
      userId,
      tenantId: resolvedTenantId,
      phoneE164,
      fullName,
      role: 'SUPER_ADMIN',
      pinCode: 'LOCKED',
      pinHash,
      entityRefId: null,
      preferredLocale: 'en',
    });

    const auditId = await auditInTx(tx, {
      tenantId: resolvedTenantId,
      actorUserId: 'SYSTEM-BOOTSTRAP-CLI',
      actorRole: 'SUPER_ADMIN',
      actionCode: 'SUPER_ADMIN_BOOTSTRAPPED',
      targetType: 'USER',
      targetId: userId,
      details: {
        phoneE164,
        fullName,
        forceAdditional,
        existingSuperAdminCount: existingSuperAdmins.length,
        createdPlatformTenant,
      },
    });

    return {
      created: true,
      idempotentReplay: false,
      userId,
      tenantId: resolvedTenantId,
      phoneE164,
      fullName,
      auditId,
      createdPlatformTenant,
    };
  });
}
