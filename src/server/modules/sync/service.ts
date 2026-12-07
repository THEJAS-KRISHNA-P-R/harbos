import crypto from 'node:crypto';
import { auditInTx, type DbPort } from '@server/ports/db.ts';
import { config } from '@server/config.ts';
import { AppError } from '@server/platform/errors.ts';
import { defaultClock } from '@server/platform/clock.ts';
import type { AuthSessionClaims } from '@server/platform/auth.ts';
import {
  allocateLotSale,
  invalidateLedgerAuditSqlLruCache,
  signLotQrPayload,
} from '@server/modules/ledger/index.ts';
import {
  fetchVesselOwnerInTx,
  getNextDailyLotSeqInTx,
  getTenantShortCodeInTx,
  inspectLotQuality,
  insertWeighedLotInTx,
} from '@server/modules/lots/index.ts';
import type { AuctionMode, InspectionGrade } from '@shared/ids.ts';
import {
  findClientCommandInTx,
  insertClientCommandInTx,
  runWithCommandSavepointInTx,
} from './repo.ts';

export interface SyncCommandOutcome {
  readonly commandId: string;
  readonly kind: 'CREATE_LOT' | 'INSPECT_LOT' | 'ALLOCATE_SALE';
  readonly status: 'APPLIED' | 'QUARANTINED' | 'REJECTED';
  readonly lotId?: string;
  readonly lotCode?: string;
  readonly lotStatus?: string;
  readonly inspectionGrade?: string | null;
  readonly allocationId?: string;
  readonly journalId?: string;
  readonly errorCode?: string;
  readonly quarantineReason?: string;
}

function normalizeCommandKind(raw: unknown): 'CREATE_LOT' | 'INSPECT_LOT' | 'ALLOCATE_SALE' {
  const s = String(raw ?? 'CREATE_LOT').trim().toUpperCase();
  if (s === 'INSPECT_LOT') return 'INSPECT_LOT';
  if (s === 'ALLOCATE_SALE') return 'ALLOCATE_SALE';
  return 'CREATE_LOT';
}

export async function processSyncCommands(
  db: DbPort,
  claims: AuthSessionClaims,
  rawCommands: ReadonlyArray<Record<string, unknown>>
) {
  if (rawCommands.length === 0) {
    throw new AppError(
      'VALIDATION_ERROR',
      'commands array with at least one command is required',
      400
    );
  }

  const tenantId = claims.tenantId;
  const results = await db.transaction(async (tx) => {
    const out: SyncCommandOutcome[] = [];

    for (let idx = 0; idx < rawCommands.length; idx += 1) {
      const cmd = rawCommands[idx] ?? {};
      const commandId = String(cmd.commandId ?? '').trim();
      const kind = normalizeCommandKind(cmd.kind ?? cmd.commandType);
      const deviceId = String(cmd.deviceId ?? 'TAB-DOCK-01');
      const nowIso = defaultClock.nowIso();

      if (!commandId) {
        throw new AppError(
          'VALIDATION_ERROR',
          'Each sync command requires a non-empty commandId',
          400
        );
      }

      const existing = await findClientCommandInTx(tx, tenantId, commandId);
      if (existing) {
        out.push({
          commandId,
          kind,
          status: existing.status as SyncCommandOutcome['status'],
          ...(existing.result_ref_id ? { lotCode: existing.result_ref_id } : {}),
          ...(existing.quarantine_reason
            ? { quarantineReason: existing.quarantine_reason }
            : {}),
        });
        continue;
      }

      // Preserve strict 400 validation for malformed legacy CREATE_LOT payloads
      if (kind === 'CREATE_LOT') {
        const vesselId = String(cmd.vesselId ?? '').trim();
        const speciesId = String(cmd.speciesId ?? '').trim();
        const totalBoxes = Number(cmd.totalBoxes ?? 0);
        let netGrams = 0n;
        try {
          netGrams = BigInt((cmd.netGrams as string | number) ?? 0);
        } catch {
          netGrams = 0n;
        }
        if (
          !vesselId ||
          !speciesId ||
          !Number.isInteger(totalBoxes) ||
          totalBoxes <= 0 ||
          netGrams <= 0n
        ) {
          throw new AppError(
            'VALIDATION_ERROR',
            'Each CREATE_LOT sync command requires commandId, vesselId, speciesId, totalBoxes > 0, and netGrams > 0',
            400
          );
        }
      }

      const savepointName = `sync_cmd_${idx}`;
      const attempt = await runWithCommandSavepointInTx(tx, savepointName, async () => {
        if (kind === 'CREATE_LOT') {
          if (
            claims.role !== 'WEIGHING_OPERATOR' &&
            claims.role !== 'HARBOUR_ADMIN' &&
            claims.role !== 'SUPER_ADMIN'
          ) {
            throw new AppError(
              'FORBIDDEN',
              `Role ${claims.role} is not permitted to sync CREATE_LOT commands`,
              403
            );
          }
          const vesselId = String(cmd.vesselId ?? '').trim();
          const speciesId = String(cmd.speciesId ?? '').trim();
          const totalBoxes = Number(cmd.totalBoxes ?? 0);
          const netGrams = BigInt((cmd.netGrams as string | number) ?? 0);

          const vessel = await fetchVesselOwnerInTx(tx, tenantId, vesselId);
          if (!vessel) {
            throw new AppError(
              'NOT_FOUND',
              `Vessel ${vesselId} not found in tenant ${tenantId}`,
              404
            );
          }

          const shortCode = await getTenantShortCodeInTx(tx, tenantId);
          const dayCode = defaultClock.getKolkataDayCode(defaultClock.now());
          const seqNum = await getNextDailyLotSeqInTx(tx, tenantId, dayCode);
          const lotId = `LOT-${crypto.randomUUID()}`;
          const lotCode = `${shortCode}-${dayCode}-${String(seqNum).padStart(3, '0')}`;
          const qrSignature = signLotQrPayload(
            lotId,
            vesselId,
            netGrams,
            config.QR_HMAC_SECRET
          );
          const weightSource: 'MANUAL' | 'BLE_SCALE' =
            cmd.weightSource === 'MANUAL' ? 'MANUAL' : 'BLE_SCALE';

          await insertWeighedLotInTx(tx, {
            lotId,
            tenantId,
            lotCode,
            vesselId,
            fishermanId: vessel.owner_fisherman_id,
            speciesId,
            totalBoxes,
            netGrams: netGrams.toString(),
            coreTempC: Number(cmd.coreTempC ?? 2.0),
            weighedByUserId: claims.sub,
            weightSource,
            qrSignature,
            nowIso,
            inspectionNotes:
              'Synced from offline dockside queue; awaiting inspection',
          });

          await insertClientCommandInTx(tx, {
            commandId,
            tenantId,
            deviceId,
            commandType: 'TAG_LOT',
            status: 'APPLIED',
            resultRefId: lotCode,
            nowIso,
          });

          await auditInTx(tx, {
            tenantId,
            actorUserId: claims.sub,
            actorRole: claims.role,
            actionCode: 'LOT_SYNCED_PENDING_INSPECTION',
            targetType: 'LOT',
            targetId: lotId,
            details: {
              commandId,
              lotCode,
              vesselId,
              speciesId,
              totalBoxes,
              netGrams: netGrams.toString(),
              status: 'WEIGHED_PENDING_INSPECTION',
            },
          });

          return {
            commandId,
            kind,
            status: 'APPLIED' as const,
            lotId,
            lotCode,
            lotStatus: 'WEIGHED_PENDING_INSPECTION',
            inspectionGrade: null,
          };
        }

        if (kind === 'INSPECT_LOT') {
          if (
            claims.role !== 'AUTHORIZED_INSPECTOR' &&
            claims.role !== 'HARBOUR_ADMIN'
          ) {
            throw new AppError(
              'FORBIDDEN',
              `Role ${claims.role} is not permitted to sync INSPECT_LOT commands`,
              403
            );
          }
          const lotId = String(cmd.lotId ?? '').trim();
          const grade = String(cmd.grade ?? cmd.inspectionGrade ?? '').trim() as InspectionGrade;
          if (!lotId || !grade) {
            throw new AppError('VALIDATION_ERROR', 'INSPECT_LOT requires lotId and grade', 400);
          }
          const inspected = await inspectLotQuality(tx, claims, lotId, {
            grade,
            coreTempC: Number(cmd.coreTempC ?? 2.0),
            notes: String(cmd.notes ?? 'Synced from offline inspector queue'),
            overrideReason:
              typeof cmd.overrideReason === 'string' ? cmd.overrideReason : undefined,
          });
          await insertClientCommandInTx(tx, {
            commandId,
            tenantId,
            deviceId,
            commandType: 'INSPECT_LOT',
            status: 'APPLIED',
            resultRefId: inspected.lotId,
            nowIso,
          });
          return {
            commandId,
            kind,
            status: 'APPLIED' as const,
            lotId: inspected.lotId,
            lotStatus: inspected.status,
            inspectionGrade: inspected.grade,
          };
        }

        // ALLOCATE_SALE
        if (
          claims.role !== 'LICENSED_AUCTIONEER' &&
          claims.role !== 'HARBOUR_ADMIN'
        ) {
          throw new AppError(
            'FORBIDDEN',
            `Role ${claims.role} is not permitted to sync ALLOCATE_SALE commands`,
            403
          );
        }
        const lotId = String(cmd.lotId ?? '').trim();
        const sessionId = String(cmd.sessionId ?? '').trim();
        const auctioneerLicenceId = String(cmd.auctioneerLicenceId ?? '').trim();
        const buyerId = String(cmd.buyerId ?? '').trim();
        const boxesRequested = Number(cmd.boxesRequested ?? cmd.boxesAllocated ?? 0);
        const pricePerKgPaise = BigInt((cmd.pricePerKgPaise as string | number) ?? 0);
        const fencingToken = Number(cmd.fencingToken ?? -1);
        const auctionMode = (String(cmd.auctionMode ?? 'PHYSICAL_SHOUT') as AuctionMode);

        if (
          claims.role === 'LICENSED_AUCTIONEER' &&
          claims.entityRefId &&
          claims.entityRefId !== auctioneerLicenceId
        ) {
          throw new AppError(
            'FORBIDDEN',
            `Auctioneer ${claims.sub} cannot sync allocation under licence ${auctioneerLicenceId}`,
            403
          );
        }

        const alloc = await allocateLotSale(tx, {
          tenantId,
          lotId,
          sessionId,
          auctionMode,
          auctioneerLicenceId,
          buyerId,
          boxesRequested,
          pricePerKgPaise,
          idempotencyKey: `SYNC-${commandId}`,
          fencingToken,
          nowIso,
        });
        invalidateLedgerAuditSqlLruCache(tenantId);

        await insertClientCommandInTx(tx, {
          commandId,
          tenantId,
          deviceId,
          commandType: 'ALLOCATE_SALE',
          status: 'APPLIED',
          resultRefId: alloc.allocationId,
          nowIso,
        });

        return {
          commandId,
          kind,
          status: 'APPLIED' as const,
          lotId,
          allocationId: alloc.allocationId,
          journalId: alloc.journalId,
        };
      });

      if (attempt.ok) {
        out.push(attempt.value);
      } else {
        const err = attempt.error;
        // Preserve 404/400 hard failure if a single-command legacy CREATE_LOT failed with NOT_FOUND
        if (
          rawCommands.length === 1 &&
          kind === 'CREATE_LOT' &&
          err instanceof AppError &&
          err.statusCode === 404
        ) {
          throw err;
        }
        const errorCode = err instanceof AppError ? err.code : 'SYNC_COMMAND_CONFLICT';
        const message = err instanceof Error ? err.message : String(err);

        await insertClientCommandInTx(tx, {
          commandId,
          tenantId,
          deviceId,
          commandType:
            kind === 'CREATE_LOT' ? 'TAG_LOT' : kind,
          status: 'QUARANTINED',
          quarantineReason: `${errorCode}: ${message}`.slice(0, 500),
          nowIso,
        });

        out.push({
          commandId,
          kind,
          status: 'QUARANTINED',
          errorCode,
          quarantineReason: message,
        });
      }
    }

    return out;
  });

  const appliedCount = results.filter((r) => r.status === 'APPLIED').length;
  const quarantinedCount = results.filter((r) => r.status === 'QUARANTINED').length;
  return {
    syncedCount: results.length,
    appliedCount,
    quarantinedCount,
    results,
  };
}
