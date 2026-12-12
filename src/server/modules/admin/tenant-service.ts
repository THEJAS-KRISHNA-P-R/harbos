import crypto from 'node:crypto';
import { withPlatform, type DbPort } from '@server/ports/db.ts';
import { AppError } from '@server/platform/errors.ts';
import {
  clearAuthTenantCache,
  type AuthSessionClaims,
} from '@server/platform/auth.ts';
import { invalidateLedgerAuditSqlLruCache } from '@server/modules/ledger/index.ts';
import {
  fetchTenantByIdForAdminInTx,
  fetchTenantFullExportInTx,
  insertAdminAuditInTx,
  listTenantsWithStatsInTx,
  updateTenantStatusInTx,
} from './repo.ts';

export async function listPlatformTenants(platformDb: DbPort) {
  const tenants = await withPlatform(platformDb, listTenantsWithStatsInTx, {
    readOnly: true,
  });
  return { tenants, total: tenants.length };
}

export async function suspendTenant(
  platformDb: DbPort,
  actor: AuthSessionClaims,
  tenantId: string,
  reason: string
) {
  const nowIso = new Date().toISOString();
  const auditId = `AUD-${crypto.randomUUID()}`;

  const result = await withPlatform(platformDb, async (tx) => {
    const tenant = await fetchTenantByIdForAdminInTx(tx, tenantId);
    if (!tenant) {
      throw new AppError('NOT_FOUND', `Tenant ${tenantId} not found`, 404);
    }
    if (tenant.status === 'OFFBOARDED') {
      throw new AppError(
        'TENANT_OFFBOARDED',
        `Tenant ${tenantId} is already offboarded and cannot be suspended.`,
        409
      );
    }

    await updateTenantStatusInTx(tx, {
      tenantId,
      status: 'SUSPENDED',
      reason,
      nowIso,
    });

    await insertAdminAuditInTx(tx, {
      auditId,
      tenantId,
      actorUserId: actor.sub,
      actorRole: actor.role,
      actionCode: 'TENANT_SUSPENDED',
      targetType: 'TENANT',
      targetId: tenantId,
      details: { previousStatus: tenant.status, reason, suspendedAt: nowIso },
      nowIso,
    });

    return {
      tenantId,
      status: 'SUSPENDED' as const,
      suspendedAt: nowIso,
      reason,
      auditId,
    };
  });

  clearAuthTenantCache(tenantId);
  invalidateLedgerAuditSqlLruCache(tenantId);
  return result;
}

export async function reactivateTenant(
  platformDb: DbPort,
  actor: AuthSessionClaims,
  tenantId: string,
  reason?: string
) {
  const nowIso = new Date().toISOString();
  const auditId = `AUD-${crypto.randomUUID()}`;

  const result = await withPlatform(platformDb, async (tx) => {
    const tenant = await fetchTenantByIdForAdminInTx(tx, tenantId);
    if (!tenant) {
      throw new AppError('NOT_FOUND', `Tenant ${tenantId} not found`, 404);
    }
    if (tenant.status === 'OFFBOARDED') {
      throw new AppError(
        'TENANT_OFFBOARDED',
        `Offboarded tenant ${tenantId} cannot be reactivated.`,
        409
      );
    }

    await updateTenantStatusInTx(tx, {
      tenantId,
      status: 'ACTIVE',
      reason: null,
      nowIso,
    });

    await insertAdminAuditInTx(tx, {
      auditId,
      tenantId,
      actorUserId: actor.sub,
      actorRole: actor.role,
      actionCode: 'TENANT_REACTIVATED',
      targetType: 'TENANT',
      targetId: tenantId,
      details: { previousStatus: tenant.status, reason: reason ?? null },
      nowIso,
    });

    return {
      tenantId,
      status: 'ACTIVE' as const,
      auditId,
    };
  });

  clearAuthTenantCache(tenantId);
  invalidateLedgerAuditSqlLruCache(tenantId);
  return result;
}

export async function exportTenantDataBundle(
  platformDb: DbPort,
  tenantId: string,
  actor?: AuthSessionClaims
) {
  const exportedAtIso = new Date().toISOString();
  const auditId = actor ? `AUD-${crypto.randomUUID()}` : null;

  const data = await withPlatform(platformDb, async (tx) => {
    const tenant = await fetchTenantByIdForAdminInTx(tx, tenantId);
    if (!tenant) {
      throw new AppError('NOT_FOUND', `Tenant ${tenantId} not found`, 404);
    }

    const dump = await fetchTenantFullExportInTx(tx, tenantId);

    if (actor && auditId) {
      await insertAdminAuditInTx(tx, {
        auditId,
        tenantId,
        actorUserId: actor.sub,
        actorRole: actor.role,
        actionCode: 'TENANT_DATA_EXPORTED',
        targetType: 'TENANT',
        targetId: tenantId,
        details: {
          exportedAt: exportedAtIso,
          lotsCount: dump.lots.length,
          journalsCount: dump.ledgerJournals.length,
          usersCount: dump.users.length,
        },
        nowIso: exportedAtIso,
      });
    }

    return { tenant, dump };
  });

  const payload = {
    schemaVersion: 'harbouros-tenant-export/v1',
    exportedAt: exportedAtIso,
    tenantId,
    tenantSlug: data.tenant.slug,
    redactions: [
      'core.users.supervisor_pin_hash',
      'core.users.pin_code',
      'harbour.beneficiary_bank_accounts.account_number_ciphertext',
      'harbour.beneficiary_bank_accounts.account_number_hash',
    ],
    counts: {
      users: data.dump.users.length,
      fishermen: data.dump.fishermen.length,
      vessels: data.dump.vessels.length,
      buyers: data.dump.buyers.length,
      lots: data.dump.lots.length,
      allocations: data.dump.allocations.length,
      ledgerJournals: data.dump.ledgerJournals.length,
      ledgerEntries: data.dump.ledgerEntries.length,
      payoutBatches: data.dump.payoutBatches.length,
      gstDocuments: data.dump.gstDocuments.length,
      saasInvoices: data.dump.saasInvoices.length,
      auditLogs: data.dump.auditLogs.length,
    },
    data: data.dump,
  };

  const json = JSON.stringify(payload, null, 2);
  const sha256 = crypto.createHash('sha256').update(json).digest('hex');

  return {
    tenantSlug: data.tenant.slug,
    exportedAt: exportedAtIso,
    sha256,
    auditId,
    payload,
    json,
  };
}

export async function offboardTenantWithExport(
  platformDb: DbPort,
  actor: AuthSessionClaims,
  tenantId: string,
  reason: string
) {
  const nowIso = new Date().toISOString();
  const auditId = `AUD-${crypto.randomUUID()}`;

  await withPlatform(platformDb, async (tx) => {
    const tenant = await fetchTenantByIdForAdminInTx(tx, tenantId);
    if (!tenant) {
      throw new AppError('NOT_FOUND', `Tenant ${tenantId} not found`, 404);
    }

    await updateTenantStatusInTx(tx, {
      tenantId,
      status: 'OFFBOARDED',
      reason,
      nowIso,
    });

    await insertAdminAuditInTx(tx, {
      auditId,
      tenantId,
      actorUserId: actor.sub,
      actorRole: actor.role,
      actionCode: 'TENANT_OFFBOARDED',
      targetType: 'TENANT',
      targetId: tenantId,
      details: { previousStatus: tenant.status, reason, offboardedAt: nowIso },
      nowIso,
    });
  });

  clearAuthTenantCache(tenantId);
  invalidateLedgerAuditSqlLruCache(tenantId);

  const exportBundle = await exportTenantDataBundle(platformDb, tenantId, actor);

  return {
    tenantId,
    status: 'OFFBOARDED' as const,
    offboardedAt: nowIso,
    reason,
    auditId,
    exportSha256: exportBundle.sha256,
    exportCounts: exportBundle.payload.counts,
    exportBundle: exportBundle.payload,
  };
}
