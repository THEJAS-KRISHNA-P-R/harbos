import { auditInTx, type DbPort } from '@server/ports/db.ts';
import { config } from '@server/config.ts';
import { AppError } from '@server/platform/errors.ts';
import type { AuthSessionClaims } from '@server/platform/auth.ts';
import {
  buildKeysetPage,
  decodeKeysetCursor,
  normalizeKeysetLimit,
  type KeysetPage,
} from '@server/platform/pagination.ts';
import { signLotQrPayload } from '@server/modules/ledger/index.ts';
import { businessDate } from '@shared/domain/business-date.ts';
import {
  countLotAllocationsInTx,
  fetchOpenLotsForBusinessDayPage,
  getTenantShortCodeAndTimezoneInTx,
  lockLotForLifecycleInTx,
  markLotVoidedInTx,
  markLotVoidRequestedInTx,
  markLotWithdrawnInTx,
  updateLotWeightInTx,
} from './repo.ts';

const ALL_OPEN_STATUSES = [
  'WEIGHED_PENDING_INSPECTION',
  'OPEN_FOR_AUCTION',
  'PARTIALLY_SOLD',
] as const;

export async function listOpenLotsForBusinessDay(
  db: DbPort,
  claims: AuthSessionClaims,
  params: {
    status?: 'ALL_OPEN' | 'WEIGHED_PENDING_INSPECTION' | 'OPEN_FOR_AUCTION' | 'PARTIALLY_SOLD' | 'UNSOLD' | undefined;
    businessDate?: string | undefined;
    floorId?: string | undefined;
    speciesId?: string | undefined;
    includeAllDates?: boolean | undefined;
    cursor?: string | undefined;
    limit?: number | undefined;
  }
): Promise<
  KeysetPage<Record<string, unknown>> & {
    readonly totalCount: number;
    readonly businessDate: string | null;
    readonly timezone: string;
  }
> {
  const tenantId = claims.tenantId;
  const tenantMeta = await getTenantShortCodeAndTimezoneInTx(db, tenantId);
  const resolvedBusinessDate = params.includeAllDates
    ? undefined
    : params.businessDate ?? businessDate(new Date(), tenantMeta.timezone);

  const statuses: ReadonlyArray<string> =
    !params.status || params.status === 'ALL_OPEN'
      ? ALL_OPEN_STATUSES
      : [params.status];

  const limit = normalizeKeysetLimit(params.limit, 200, 500);
  const cursor = params.cursor ? decodeKeysetCursor(params.cursor) : null;
  const fishermanId =
    claims.role === 'FISHERMAN_BOAT_OWNER' && claims.entityRefId
      ? claims.entityRefId
      : undefined;

  const { rows, totalCount } = await fetchOpenLotsForBusinessDayPage(db, {
    tenantId,
    statuses,
    businessDate: resolvedBusinessDate,
    floorId: params.floorId,
    speciesId: params.speciesId,
    fishermanId,
    cursor,
    limitPlusOne: limit + 1,
  });

  const page = buildKeysetPage(
    rows,
    limit,
    (r) => String(r.created_at),
    (r) => String(r.lot_id)
  );

  return {
    ...page,
    totalCount,
    businessDate: resolvedBusinessDate ?? null,
    timezone: tenantMeta.timezone,
  };
}

/**
 * Two-person lot VOID flow for dockside weighing errors before any sale allocation.
 * Step 1: Operator A requests void with a reason -> records void_requested_by_user_id.
 * Step 2: Different Operator B approves void -> marks lot VOIDED (0 available boxes).
 */
export async function requestOrApproveLotVoid(
  db: DbPort,
  claims: AuthSessionClaims,
  lotId: string,
  reason: string
): Promise<{
  status: 'PENDING_SECOND_APPROVAL' | 'VOIDED';
  lotId: string;
  lotCode: string;
  requestedByUserId: string;
  approvedByUserId: string | null;
  reason: string;
  voidedAt: string | null;
}> {
  const tenantId = claims.tenantId;
  const trimmedReason = reason.trim();
  const nowIso = new Date().toISOString();

  return db.transaction(async (tx) => {
    const lot = await lockLotForLifecycleInTx(tx, tenantId, lotId);
    if (!lot) {
      throw new AppError('NOT_FOUND', `Lot ${lotId} not found`, 404);
    }
    if (lot.status === 'VOIDED') {
      throw new AppError('CONFLICT', `Lot ${lot.lot_code} is already VOIDED`, 409);
    }
    if (lot.status === 'WITHDRAWN') {
      throw new AppError('CONFLICT', `Lot ${lot.lot_code} is already WITHDRAWN`, 409);
    }

    const allocCount = await countLotAllocationsInTx(tx, tenantId, lotId);
    if (
      allocCount > 0 ||
      lot.status === 'PARTIALLY_SOLD' ||
      lot.status === 'FULLY_SOLD'
    ) {
      throw new AppError(
        'LOT_ALREADY_ALLOCATED',
        `Lot ${lot.lot_code} already has ${allocCount} sale allocation(s) and cannot be voided; use dual-key ledger reversal instead.`,
        409
      );
    }

    if (!lot.void_requested_by_user_id) {
      await markLotVoidRequestedInTx(tx, {
        tenantId,
        lotId,
        requestedByUserId: claims.sub,
        reason: trimmedReason,
        nowIso,
      });

      await auditInTx(tx, {
        tenantId,
        actorUserId: claims.sub,
        actorRole: claims.role,
        actionCode: 'LOT_VOID_REQUESTED',
        targetType: 'LOT',
        targetId: lotId,
        details: {
          lotCode: lot.lot_code,
          reason: trimmedReason,
          actorName: claims.fullName,
        },
      });

      return {
        status: 'PENDING_SECOND_APPROVAL',
        lotId: lot.lot_id,
        lotCode: lot.lot_code,
        requestedByUserId: claims.sub,
        approvedByUserId: null,
        reason: trimmedReason,
        voidedAt: null,
      };
    }

    if (lot.void_requested_by_user_id === claims.sub) {
      throw new AppError(
        'DUAL_OPERATOR_REQUIRED',
        'Two-person approval required: a different operator must approve voiding this lot.',
        403
      );
    }

    const finalReason = lot.void_reason || trimmedReason;
    await markLotVoidedInTx(tx, {
      tenantId,
      lotId,
      approvedByUserId: claims.sub,
      reason: finalReason,
      nowIso,
    });

    await auditInTx(tx, {
      tenantId,
      actorUserId: claims.sub,
      actorRole: claims.role,
      actionCode: 'LOT_VOIDED',
      targetType: 'LOT',
      targetId: lotId,
      details: {
        lotCode: lot.lot_code,
        requestedByUserId: lot.void_requested_by_user_id,
        approvedByUserId: claims.sub,
        reason: finalReason,
        voidedAt: nowIso,
      },
    });

    return {
      status: 'VOIDED',
      lotId: lot.lot_id,
      lotCode: lot.lot_code,
      requestedByUserId: lot.void_requested_by_user_id,
      approvedByUserId: claims.sub,
      reason: finalReason,
      voidedAt: nowIso,
    };
  });
}

export async function withdrawLot(
  db: DbPort,
  claims: AuthSessionClaims,
  lotId: string,
  reason: string
): Promise<{
  status: 'WITHDRAWN';
  lotId: string;
  lotCode: string;
  withdrawnAt: string;
  reason: string;
}> {
  const tenantId = claims.tenantId;
  const trimmedReason = reason.trim();
  const nowIso = new Date().toISOString();

  return db.transaction(async (tx) => {
    const lot = await lockLotForLifecycleInTx(tx, tenantId, lotId);
    if (!lot) {
      throw new AppError('NOT_FOUND', `Lot ${lotId} not found`, 404);
    }

    if (
      claims.role === 'FISHERMAN_BOAT_OWNER' &&
      claims.entityRefId &&
      lot.fisherman_id !== claims.entityRefId
    ) {
      throw new AppError(
        'FORBIDDEN',
        'Fishermen may only withdraw their own vessel lots.',
        403
      );
    }

    if (lot.status === 'VOIDED' || lot.status === 'WITHDRAWN') {
      throw new AppError('CONFLICT', `Lot ${lot.lot_code} is already ${lot.status}`, 409);
    }

    const allocCount = await countLotAllocationsInTx(tx, tenantId, lotId);
    if (
      allocCount > 0 ||
      lot.status === 'PARTIALLY_SOLD' ||
      lot.status === 'FULLY_SOLD'
    ) {
      throw new AppError(
        'LOT_ALREADY_ALLOCATED',
        `Lot ${lot.lot_code} already has sale allocation(s) and cannot be withdrawn.`,
        409
      );
    }

    await markLotWithdrawnInTx(tx, {
      tenantId,
      lotId,
      withdrawnByUserId: claims.sub,
      reason: trimmedReason,
      nowIso,
    });

    await auditInTx(tx, {
      tenantId,
      actorUserId: claims.sub,
      actorRole: claims.role,
      actionCode: 'LOT_WITHDRAWN',
      targetType: 'LOT',
      targetId: lotId,
      details: {
        lotCode: lot.lot_code,
        fishermanId: lot.fisherman_id,
        reason: trimmedReason,
        withdrawnAt: nowIso,
      },
    });

    return {
      status: 'WITHDRAWN',
      lotId: lot.lot_id,
      lotCode: lot.lot_code,
      withdrawnAt: nowIso,
      reason: trimmedReason,
    };
  });
}

export async function correctLotWeight(
  db: DbPort,
  claims: AuthSessionClaims,
  lotId: string,
  input: {
    netGrams: number | string;
    totalBoxes?: number | undefined;
    reason: string;
  }
): Promise<{
  lotId: string;
  lotCode: string;
  previousNetGrams: string;
  netGrams: string;
  originalNetGrams: string;
  totalBoxes: number;
  qrSignature: string;
  correctedAt: string;
  reason: string;
}> {
  const tenantId = claims.tenantId;
  const newNetGrams = BigInt(String(input.netGrams));
  if (newNetGrams <= 0n) {
    throw new AppError('VALIDATION_ERROR', 'netGrams must be a positive integer', 400);
  }
  const trimmedReason = input.reason.trim();
  const nowIso = new Date().toISOString();

  return db.transaction(async (tx) => {
    const lot = await lockLotForLifecycleInTx(tx, tenantId, lotId);
    if (!lot) {
      throw new AppError('NOT_FOUND', `Lot ${lotId} not found`, 404);
    }
    if (lot.status === 'VOIDED' || lot.status === 'WITHDRAWN') {
      throw new AppError(
        'CONFLICT',
        `Lot ${lot.lot_code} is ${lot.status} and weight cannot be corrected.`,
        409
      );
    }

    const allocCount = await countLotAllocationsInTx(tx, tenantId, lotId);
    if (
      allocCount > 0 ||
      lot.status === 'PARTIALLY_SOLD' ||
      lot.status === 'FULLY_SOLD'
    ) {
      throw new AppError(
        'LOT_ALREADY_ALLOCATED',
        `Weight correction is blocked after sale allocation (${allocCount} allocation(s) exist on ${lot.lot_code}).`,
        409
      );
    }

    const nextBoxes = input.totalBoxes ?? lot.total_boxes;
    const newQrSignature = signLotQrPayload(
      lot.lot_id,
      lot.vessel_id,
      newNetGrams,
      config.QR_HMAC_SECRET
    );

    await updateLotWeightInTx(tx, {
      tenantId,
      lotId,
      newNetGrams: newNetGrams.toString(),
      newTotalBoxes: nextBoxes,
      newQrSignature,
      correctedByUserId: claims.sub,
      reason: trimmedReason,
      nowIso,
    });

    await auditInTx(tx, {
      tenantId,
      actorUserId: claims.sub,
      actorRole: claims.role,
      actionCode: 'LOT_WEIGHT_CORRECTED',
      targetType: 'LOT',
      targetId: lotId,
      details: {
        lotCode: lot.lot_code,
        previousNetGrams: lot.net_grams,
        newNetGrams: newNetGrams.toString(),
        previousTotalBoxes: lot.total_boxes,
        newTotalBoxes: nextBoxes,
        reason: trimmedReason,
        correctedAt: nowIso,
      },
    });

    return {
      lotId: lot.lot_id,
      lotCode: lot.lot_code,
      previousNetGrams: lot.net_grams,
      netGrams: newNetGrams.toString(),
      originalNetGrams: lot.original_net_grams ?? lot.net_grams,
      totalBoxes: nextBoxes,
      qrSignature: newQrSignature,
      correctedAt: nowIso,
      reason: trimmedReason,
    };
  });
}
