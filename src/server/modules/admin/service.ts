import crypto from 'node:crypto';
import { withPlatform, type DbPort } from '@server/ports/db.ts';
import { AppError } from '@server/platform/errors.ts';
import {
  clearAuthUserCache,
  hashSupervisorPin,
  type AuthSessionClaims,
} from '@server/platform/auth.ts';
import { invalidateLedgerAuditSqlLruCache } from '@server/modules/ledger/index.ts';
import type { Role } from '@shared/contracts/rbac.ts';
import {
  clearOtpLockoutForPhoneInTx,
  fetchTargetUserInTx,
  insertAdminAuditInTx,
  listAdminUsersInTx,
  revokeUserSessionsInTx,
  setAdminUserActiveStatusInTx,
  updateAdminUserInTx,
  updateUserSupervisorPinInTx,
} from './repo.ts';
export {
  exportTenantDataBundle,
  listPlatformTenants,
  offboardTenantWithExport,
  reactivateTenant,
  suspendTenant,
} from './tenant-service.ts';

function assertCanManageUser(
  actor: AuthSessionClaims,
  target: { user_id: string; tenant_id: string; role: Role },
  newRole?: Role
): void {
  if (actor.role !== 'SUPER_ADMIN') {
    if (target.tenant_id !== actor.tenantId) {
      throw new AppError(
        'FORBIDDEN',
        'Harbour administrators can only manage operators within their own harbour.',
        403
      );
    }
    if (target.role === 'SUPER_ADMIN') {
      throw new AppError(
        'PRIVILEGE_ESCALATION_BLOCKED',
        'Harbour administrators cannot modify, deactivate, or reset SUPER_ADMIN accounts.',
        403
      );
    }
    if (newRole === 'SUPER_ADMIN') {
      throw new AppError(
        'PRIVILEGE_ESCALATION_BLOCKED',
        'Harbour administrators cannot promote any user to SUPER_ADMIN.',
        403
      );
    }
  }
}

export async function listManagedUsers(
  platformDb: DbPort,
  actor: AuthSessionClaims,
  query: {
    q?: string | undefined;
    search?: string | undefined;
    role?: Role | undefined;
    isActive?: 'true' | 'false' | undefined;
    tenantId?: string | undefined;
    limit?: number | undefined;
  }
) {
  const effectiveTenantId =
    actor.role === 'SUPER_ADMIN'
      ? (query.tenantId ?? actor.tenantId)
      : actor.tenantId;

  const isActive =
    query.isActive === 'true'
      ? true
      : query.isActive === 'false'
        ? false
        : undefined;

  const users = await withPlatform(
    platformDb,
    (tx) =>
      listAdminUsersInTx(tx, {
        tenantId: effectiveTenantId === 'ALL' && actor.role === 'SUPER_ADMIN'
          ? undefined
          : effectiveTenantId,
        q: query.q ?? query.search,
        role: query.role,
        isActive,
        limit: query.limit ?? 100,
      }),
    { readOnly: true }
  );

  return { users, total: users.length };
}

export async function updateManagedUser(
  platformDb: DbPort,
  actor: AuthSessionClaims,
  userId: string,
  input: {
    fullName?: string | undefined;
    role?: Role | undefined;
    entityRefId?: string | null | undefined;
    preferredLocale?: 'en' | 'ml' | undefined;
  }
) {
  const nowIso = new Date().toISOString();
  const auditId = `AUD-${crypto.randomUUID()}`;

  const result = await withPlatform(platformDb, async (tx) => {
    const existing = await fetchTargetUserInTx(tx, userId);
    if (!existing) {
      throw new AppError('NOT_FOUND', `User ${userId} not found`, 404);
    }
    assertCanManageUser(actor, existing, input.role);

    const nextFullName = input.fullName ?? existing.full_name;
    const nextRole = input.role ?? existing.role;
    const nextEntityRefId =
      input.entityRefId !== undefined ? input.entityRefId : existing.entity_ref_id;
    const nextLocale = input.preferredLocale ?? existing.preferred_locale;

    await updateAdminUserInTx(tx, {
      userId,
      fullName: nextFullName,
      role: nextRole,
      entityRefId: nextEntityRefId,
      preferredLocale: nextLocale,
    });

    await insertAdminAuditInTx(tx, {
      auditId,
      tenantId: existing.tenant_id,
      actorUserId: actor.sub,
      actorRole: actor.role,
      actionCode: 'ADMIN_USER_UPDATED',
      targetType: 'USER',
      targetId: userId,
      details: {
        previous: {
          fullName: existing.full_name,
          role: existing.role,
          entityRefId: existing.entity_ref_id,
          preferredLocale: existing.preferred_locale,
        },
        updated: {
          fullName: nextFullName,
          role: nextRole,
          entityRefId: nextEntityRefId,
          preferredLocale: nextLocale,
        },
      },
      nowIso,
    });

    return {
      userId,
      tenantId: existing.tenant_id,
      fullName: nextFullName,
      role: nextRole,
      entityRefId: nextEntityRefId,
      preferredLocale: nextLocale,
      auditId,
    };
  });

  clearAuthUserCache(userId);
  invalidateLedgerAuditSqlLruCache(result.tenantId);
  return result;
}

export async function setManagedUserStatus(
  platformDb: DbPort,
  actor: AuthSessionClaims,
  userId: string,
  input: { isActive: boolean; reason?: string | undefined }
) {
  if (!input.isActive && userId === actor.sub) {
    throw new AppError(
      'VALIDATION_ERROR',
      'Administrators cannot deactivate their own active account.',
      400
    );
  }

  const nowIso = new Date().toISOString();
  const auditId = `AUD-${crypto.randomUUID()}`;

  const result = await withPlatform(platformDb, async (tx) => {
    const existing = await fetchTargetUserInTx(tx, userId);
    if (!existing) {
      throw new AppError('NOT_FOUND', `User ${userId} not found`, 404);
    }
    assertCanManageUser(actor, existing);

    await setAdminUserActiveStatusInTx(tx, {
      userId,
      isActive: input.isActive,
      nowIso,
    });

    await insertAdminAuditInTx(tx, {
      auditId,
      tenantId: existing.tenant_id,
      actorUserId: actor.sub,
      actorRole: actor.role,
      actionCode: input.isActive
        ? 'ADMIN_USER_REACTIVATED'
        : 'ADMIN_USER_DEACTIVATED',
      targetType: 'USER',
      targetId: userId,
      details: {
        previousActive: existing.is_active,
        isActive: input.isActive,
        reason: input.reason ?? null,
      },
      nowIso,
    });

    return {
      userId,
      tenantId: existing.tenant_id,
      isActive: input.isActive,
      auditId,
    };
  });

  clearAuthUserCache(userId);
  invalidateLedgerAuditSqlLruCache(result.tenantId);
  return result;
}

export async function revokeManagedUserSessions(
  platformDb: DbPort,
  actor: AuthSessionClaims,
  userId: string,
  reason?: string
) {
  const nowIso = new Date().toISOString();
  const auditId = `AUD-${crypto.randomUUID()}`;

  const result = await withPlatform(platformDb, async (tx) => {
    const existing = await fetchTargetUserInTx(tx, userId);
    if (!existing) {
      throw new AppError('NOT_FOUND', `User ${userId} not found`, 404);
    }
    assertCanManageUser(actor, existing);

    const revokedRefreshCount = await revokeUserSessionsInTx(tx, {
      userId,
      nowIso,
    });

    await insertAdminAuditInTx(tx, {
      auditId,
      tenantId: existing.tenant_id,
      actorUserId: actor.sub,
      actorRole: actor.role,
      actionCode: 'ADMIN_USER_SESSIONS_REVOKED',
      targetType: 'USER',
      targetId: userId,
      details: {
        revokedRefreshTokens: revokedRefreshCount,
        sessionsRevokedAt: nowIso,
        reason: reason ?? null,
      },
      nowIso,
    });

    return {
      userId,
      tenantId: existing.tenant_id,
      sessionsRevokedAt: nowIso,
      revokedRefreshTokens: revokedRefreshCount,
      auditId,
    };
  });

  clearAuthUserCache(userId);
  invalidateLedgerAuditSqlLruCache(result.tenantId);
  return result;
}

export async function clearManagedUserOtpLockout(
  platformDb: DbPort,
  actor: AuthSessionClaims,
  userId: string
) {
  const nowIso = new Date().toISOString();
  const auditId = `AUD-${crypto.randomUUID()}`;

  const result = await withPlatform(platformDb, async (tx) => {
    const existing = await fetchTargetUserInTx(tx, userId);
    if (!existing) {
      throw new AppError('NOT_FOUND', `User ${userId} not found`, 404);
    }
    assertCanManageUser(actor, existing);

    const clearedChallenges = await clearOtpLockoutForPhoneInTx(
      tx,
      existing.phone_e164
    );

    await insertAdminAuditInTx(tx, {
      auditId,
      tenantId: existing.tenant_id,
      actorUserId: actor.sub,
      actorRole: actor.role,
      actionCode: 'ADMIN_USER_OTP_LOCKOUT_CLEARED',
      targetType: 'USER',
      targetId: userId,
      details: {
        phoneE164: existing.phone_e164,
        clearedChallenges,
      },
      nowIso,
    });

    return {
      userId,
      tenantId: existing.tenant_id,
      phoneE164: existing.phone_e164,
      clearedChallenges,
      auditId,
    };
  });

  invalidateLedgerAuditSqlLruCache(result.tenantId);
  return result;
}

export async function setManagedUserSupervisorPin(
  platformDb: DbPort,
  actor: AuthSessionClaims,
  userId: string,
  input: { pin: string; reason?: string | undefined }
) {
  const nowIso = new Date().toISOString();
  const auditId = `AUD-${crypto.randomUUID()}`;
  const pinHash = hashSupervisorPin(input.pin);

  const result = await withPlatform(platformDb, async (tx) => {
    const existing = await fetchTargetUserInTx(tx, userId);
    if (!existing) {
      throw new AppError('NOT_FOUND', `User ${userId} not found`, 404);
    }
    assertCanManageUser(actor, existing);

    await updateUserSupervisorPinInTx(tx, { userId, pinHash });

    await insertAdminAuditInTx(tx, {
      auditId,
      tenantId: existing.tenant_id,
      actorUserId: actor.sub,
      actorRole: actor.role,
      actionCode: 'ADMIN_USER_SUPERVISOR_PIN_SET',
      targetType: 'USER',
      targetId: userId,
      details: {
        pinLength: input.pin.length,
        algorithm: 'scrypt',
        reason: input.reason ?? null,
      },
      nowIso,
    });

    return {
      userId,
      tenantId: existing.tenant_id,
      pinConfigured: true,
      auditId,
    };
  });

  invalidateLedgerAuditSqlLruCache(result.tenantId);
  return result;
}
