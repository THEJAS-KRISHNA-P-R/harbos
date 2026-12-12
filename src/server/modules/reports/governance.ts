import crypto from 'node:crypto';
import { auditInTx, type DbPort } from '@server/ports/db.ts';
import { config } from '@server/config.ts';
import { AppError } from '@server/platform/errors.ts';
import { businessDate } from '@shared/domain/business-date.ts';
import {
  fetchAuditArchiveDigestData,
  fetchTenantTimezone,
  listTrawlBanWindowsForTenant,
  upsertTrawlBanWindowInTx,
  type TrawlBanWindowRow,
} from './repo.ts';

export async function getTenantTrawlBanStatus(
  db: DbPort,
  tenantId: string,
  referenceDateIso?: string
) {
  const [windows, tenantTz] = await Promise.all([
    listTrawlBanWindowsForTenant(db, tenantId),
    fetchTenantTimezone(db, tenantId),
  ]);
  const today = businessDate(referenceDateIso ?? new Date().toISOString(), tenantTz);
  const currentActiveWindow =
    windows.find((w) => w.is_active && w.starts_on <= today && today <= w.ends_on) ?? null;

  return {
    tenantId,
    timezone: tenantTz,
    asOfDate: today,
    banActiveToday: currentActiveWindow !== null,
    activeWindow: currentActiveWindow,
    windows,
  };
}

export async function saveTrawlBanWindow(
  db: DbPort,
  params: {
    tenantId: string;
    actorUserId: string;
    actorRole: string;
    windowId?: string | undefined;
    seasonLabel: string;
    startsOn: string;
    endsOn: string;
    exemptVesselClasses: string;
    advisoryNote: string;
    isActive: boolean;
  }
): Promise<TrawlBanWindowRow> {
  if (params.endsOn < params.startsOn) {
    throw new AppError(
      'VALIDATION_ERROR',
      'Trawl-ban end date must be on or after start date',
      400
    );
  }

  return db.transaction(async (tx) => {
    const windowId =
      params.windowId?.trim() ||
      `TBW-${crypto.randomUUID().slice(0, 10).toUpperCase()}`;
    const nowIso = new Date().toISOString();

    const saved = await upsertTrawlBanWindowInTx(tx, {
      window_id: windowId,
      tenant_id: params.tenantId,
      season_label: params.seasonLabel.trim(),
      starts_on: params.startsOn,
      ends_on: params.endsOn,
      exempt_vessel_classes: params.exemptVesselClasses.trim(),
      advisory_note: params.advisoryNote.trim(),
      is_active: params.isActive,
      updated_by_user_id: params.actorUserId,
      updated_at: nowIso,
    });

    await auditInTx(tx, {
      tenantId: params.tenantId,
      actorUserId: params.actorUserId,
      actorRole: params.actorRole,
      actionCode: 'TRAWL_BAN_WINDOW_UPDATED',
      targetType: 'TRAWL_BAN_WINDOW',
      targetId: windowId,
      details: {
        seasonLabel: saved.season_label,
        startsOn: saved.starts_on,
        endsOn: saved.ends_on,
        isActive: saved.is_active,
      },
    });

    return saved;
  });
}

export async function buildSignedAuditArchiveSnapshot(
  db: DbPort,
  tenantId: string
) {
  const data = await fetchAuditArchiveDigestData(db, tenantId);
  const generatedAt = new Date().toISOString();
  const payload = {
    schemaVersion: 'harbouros.audit-archive.v1',
    generatedAt,
    tenantId,
    tenantSlug: data.tenant?.slug ?? tenantId,
    tenantName: data.tenant?.name_en ?? tenantId,
    ledgerIntegrity: {
      journalCount: data.journalCount,
      totalDebitsPaise: data.totalDebitsPaise,
      totalCreditsPaise: data.totalCreditsPaise,
      balanced: data.totalDebitsPaise === data.totalCreditsPaise,
      headJournalId: data.headJournal?.journal_id ?? null,
      headRowHash: data.headJournal?.row_hash ?? null,
      headCreatedAt: data.headJournal?.created_at ?? null,
    },
    auditLogCount: data.auditLogCount,
    payoutBatches: data.payoutBatches,
  };

  const canonical = JSON.stringify(payload);
  const sha256Digest = crypto.createHash('sha256').update(canonical).digest('hex');
  const hmacSignature = crypto
    .createHmac('sha256', config.QR_HMAC_SECRET)
    .update(canonical)
    .digest('hex');

  return {
    ...payload,
    integritySeal: {
      algorithm: 'HMAC-SHA256',
      sha256Digest,
      signature: hmacSignature,
    },
  };
}
