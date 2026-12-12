import crypto from 'node:crypto';
import { auditInTx, type DbPort } from '@server/ports/db.ts';
import { config } from '@server/config.ts';
import { AppError } from '@server/platform/errors.ts';
import {
  verifySupervisorPin,
  type AuthSessionClaims,
} from '@server/platform/auth.ts';
import {
  buildKeysetPage,
  decodeKeysetCursor,
  normalizeKeysetLimit,
  type KeysetPage,
} from '@server/platform/pagination.ts';
import { signLotQrPayload } from '@server/modules/ledger/index.ts';
import { ACT_16_2021_CITATIONS } from '@shared/contracts/statute.ts';
import type { InspectionGrade } from '@shared/ids.ts';
import { defaultClock, type Clock } from '@server/platform/clock.ts';
import { businessDate } from '@shared/domain/business-date.ts';
import {
  countLotAllocationsInTx,
  fetchLotGatePassDetailsInTx,
  fetchLotsKeysetPage,
  fetchSupervisorPinsInTx,
  fetchVesselOwnerInTx,
  findLotStatusForReprintInTx,
  getNextDailyLotSeqInTx,
  getTenantShortCodeAndTimezoneInTx,
  insertWeighedLotInTx,
  lockLotForInspectionInTx,
  updateLotInspectionInTx,
} from './repo.ts';

export async function listLotsKeyset(
  db: DbPort,
  params: {
    tenantId: string;
    cursor?: string | undefined;
    limit?: number | undefined;
    status?: string | undefined;
    vesselId?: string | undefined;
    speciesId?: string | undefined;
    fishermanId?: string | undefined;
    businessDate?: string | undefined;
    floorId?: string | undefined;
  }
): Promise<KeysetPage<Record<string, unknown>>> {
  const limit = normalizeKeysetLimit(params.limit, 50, 200);
  const cursor = params.cursor ? decodeKeysetCursor(params.cursor) : null;
  const rows = await fetchLotsKeysetPage(db, {
    tenantId: params.tenantId,
    limitPlusOne: limit + 1,
    cursor,
    status: params.status,
    vesselId: params.vesselId,
    speciesId: params.speciesId,
    fishermanId: params.fishermanId,
    businessDate: params.businessDate,
    floorId: params.floorId,
  });
  return buildKeysetPage(
    rows,
    limit,
    (r) => String(r.created_at),
    (r) => String(r.lot_id)
  );
}

export async function createAndTagLot(
  db: DbPort,
  claims: AuthSessionClaims,
  input: {
    vesselId?: string | undefined;
    speciesId?: string | undefined;
    totalBoxes?: number | undefined;
    netGrams?: number | string | undefined;
    coreTempC?: number | undefined;
    weightSource?: string | undefined;
    supervisorPin?: string | undefined;
    floorId?: string | undefined;
  },
  clock: Clock = defaultClock
) {
  const tenantId = claims.tenantId;
  const vesselId = String(input.vesselId ?? '').trim();
  const speciesId = String(input.speciesId ?? '').trim();
  const totalBoxes = Number(input.totalBoxes ?? 0);
  let netGrams = 0n;
  try {
    netGrams = BigInt(input.netGrams ?? 0);
  } catch {
    netGrams = 0n;
  }
  const coreTempC = Number(input.coreTempC ?? 2.0);
  const rawWeightSource = String(input.weightSource ?? 'MANUAL').trim();
  const weightSource: 'MANUAL' | 'BLE_SCALE' =
    rawWeightSource === 'BLE_SCALE' ? 'BLE_SCALE' : 'MANUAL';
  const supervisorPin = String(input.supervisorPin ?? '');

  if (
    !vesselId ||
    !speciesId ||
    !Number.isInteger(totalBoxes) ||
    totalBoxes <= 0 ||
    netGrams <= 0n
  ) {
    throw new AppError(
      'VALIDATION_ERROR',
      'vesselId, speciesId, totalBoxes > 0, and netGrams > 0 are required',
      400
    );
  }

  return db.transaction(async (tx) => {
    if (weightSource === 'MANUAL') {
      const pinRows = await fetchSupervisorPinsInTx(tx, tenantId);
      const pinAuthorized = pinRows.some((r) =>
        verifySupervisorPin(supervisorPin, r.supervisor_pin_hash, r.pin_code)
      );
      if (!pinAuthorized) {
        throw new AppError(
          'FORBIDDEN',
          'Valid supervisor PIN required for manual scale weight override.',
          403
        );
      }
    }

    const vessel = await fetchVesselOwnerInTx(tx, tenantId, vesselId);
    if (!vessel) {
      throw new AppError(
        'NOT_FOUND',
        'Vessel not found in this harbour',
        404
      );
    }

    const tenantMeta = await getTenantShortCodeAndTimezoneInTx(tx, tenantId);
    const nowDate = clock.now();
    const nowIso = clock.nowIso();
    const lotBusinessDate = businessDate(nowDate, tenantMeta.timezone);
    const dayCode = clock.getKolkataDayCode(nowDate);
    const seqNum = await getNextDailyLotSeqInTx(tx, tenantId, dayCode);
    const lotId = `LOT-${crypto.randomUUID()}`;
    const lotCode = `${tenantMeta.shortCode}-${dayCode}-${String(seqNum).padStart(3, '0')}`;
    const qrSignature = signLotQrPayload(
      lotId,
      vesselId,
      netGrams,
      config.QR_HMAC_SECRET
    );

    await insertWeighedLotInTx(tx, {
      lotId,
      tenantId,
      lotCode,
      vesselId,
      fishermanId: vessel.owner_fisherman_id,
      speciesId,
      totalBoxes,
      netGrams: netGrams.toString(),
      coreTempC,
      weighedByUserId: claims.sub,
      weightSource,
      qrSignature,
      nowIso,
      businessDate: lotBusinessDate,
      floorId: input.floorId ?? null,
    });

    await auditInTx(tx, {
      tenantId,
      actorUserId: claims.sub,
      actorRole: claims.role,
      actionCode: 'LOT_WEIGHED_AND_TAGGED',
      targetType: 'LOT',
      targetId: lotId,
      details: {
        lotCode,
        weightSource,
        netGrams: netGrams.toString(),
        qrSignature,
        businessDate: lotBusinessDate,
        status: 'WEIGHED_PENDING_INSPECTION',
      },
    });

    return {
      lotId,
      lotCode,
      qrSignature,
      netGrams: netGrams.toString(),
      totalBoxes,
      businessDate: lotBusinessDate,
      status: 'WEIGHED_PENDING_INSPECTION' as const,
      inspectionGrade: null,
    };
  });
}

export async function inspectLotQuality(
  db: DbPort,
  claims: AuthSessionClaims,
  lotId: string,
  input: {
    grade: InspectionGrade;
    coreTempC: number;
    notes: string;
    overrideReason?: string | undefined;
  }
) {
  const tenantId = claims.tenantId;
  const newStatus =
    input.grade === 'REJECTED_UNFIT' ? 'BLOCKED_UNFIT' : 'OPEN_FOR_AUCTION';

  const updatedLot = await db.transaction(async (tx) => {
    const existingLot = await lockLotForInspectionInTx(tx, tenantId, lotId);
    if (!existingLot) {
      throw new AppError(
        'NOT_FOUND',
        `Lot ${lotId} not found in tenant ${tenantId}`,
        404
      );
    }

    if (
      existingLot.weighed_by_user_id &&
      existingLot.weighed_by_user_id === claims.sub
    ) {
      const canOverride =
        claims.role === 'HARBOUR_ADMIN' &&
        typeof input.overrideReason === 'string' &&
        input.overrideReason.trim().length >= 5;
      if (!canOverride) {
        throw new AppError(
          'SELF_INSPECTION_FORBIDDEN',
          `Independent quality gate (${ACT_16_2021_CITATIONS.QUALITY_INSPECTION_GATE}): Operator who weighed the lot cannot perform Section 21 inspection.`,
          403
        );
      }
    }

    if (
      existingLot.status === 'VOIDED' ||
      existingLot.status === 'WITHDRAWN'
    ) {
      throw new AppError(
        'CONFLICT',
        `Lot ${existingLot.lot_code} is ${existingLot.status} and cannot be inspected.`,
        409
      );
    }

    const allocCount = await countLotAllocationsInTx(tx, tenantId, lotId);
    if (
      allocCount > 0 ||
      existingLot.status === 'PARTIALLY_SOLD' ||
      existingLot.status === 'FULLY_SOLD'
    ) {
      throw new AppError(
        'CONFLICT',
        `Lot ${existingLot.lot_code} already has sale allocations and cannot be re-inspected.`,
        409
      );
    }

    const upd = await updateLotInspectionInTx(tx, {
      tenantId,
      lotId,
      grade: input.grade,
      coreTempC: input.coreTempC,
      notes: input.notes,
      inspectedByUserId: claims.sub,
      newStatus,
    });

    await auditInTx(tx, {
      tenantId,
      actorUserId: claims.sub,
      actorRole: claims.role,
      actionCode:
        input.grade === 'REJECTED_UNFIT'
          ? 'QUALITY_INSPECTION_REJECTED_S21'
          : 'QUALITY_INSPECTION_PASSED_S21',
      targetType: 'LOT',
      targetId: lotId,
      details: {
        actorName: claims.fullName,
        grade: input.grade,
        coreTempC: input.coreTempC,
        status: newStatus,
        statutoryRef: ACT_16_2021_CITATIONS.QUALITY_INSPECTION_GATE,
        ...(input.overrideReason
          ? { overrideReason: input.overrideReason }
          : {}),
      },
    });

    return upd;
  });

  return {
    lotId: updatedLot.lot_id,
    grade: input.grade,
    coreTempC: input.coreTempC,
    status: updatedLot.status,
  };
}

export async function recordLotSlipReprint(
  db: DbPort,
  claims: AuthSessionClaims,
  lotId: string,
  input: {
    slipType: 'LOT_LABEL' | 'BUYER_SALE_SLIP' | 'FISHERMAN_SETTLEMENT_SLIP';
    paperSize: '58mm' | '80mm' | 'A4';
    reason: string;
  }
) {
  return db.transaction(async (tx) => {
    const lotMeta = await findLotStatusForReprintInTx(tx, claims.tenantId, lotId);
    const isVoidTag = lotMeta?.status === 'VOIDED';
    const watermark = isVoidTag ? ('VOID — REPRINT' as const) : ('REPRINT' as const);

    const auditId = await auditInTx(tx, {
      tenantId: claims.tenantId,
      actorUserId: claims.sub,
      actorRole: claims.role,
      actionCode: isVoidTag ? 'LOT_VOID_TAG_REPRINTED' : 'LOT_SLIP_REPRINTED',
      targetType: 'LOT',
      targetId: lotId,
      details: {
        actorName: claims.fullName,
        slipType: input.slipType,
        paperSize: input.paperSize,
        reason: input.reason,
        watermark,
        isVoidTag,
        ...(lotMeta?.void_reason ? { voidReason: lotMeta.void_reason } : {}),
      },
    });
    return {
      reprinted: true,
      watermark,
      isVoidTag,
      ...(lotMeta?.void_reason ? { voidReason: lotMeta.void_reason } : {}),
      lotId,
      slipType: input.slipType,
      paperSize: input.paperSize,
      auditId,
      reprintedAt: new Date().toISOString(),
    };
  });
}

function timingSafeHexMatch(a: string, b: string): boolean {
  const bufA = Buffer.from(a.trim().toLowerCase(), 'utf8');
  const bufB = Buffer.from(b.trim().toLowerCase(), 'utf8');
  if (bufA.length === 0 || bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export async function verifyLotQrGatePass(
  db: DbPort,
  claims: AuthSessionClaims,
  input: {
    lotId?: string | undefined;
    lotCode?: string | undefined;
    qrSignature?: string | undefined;
    rawQrPayload?: string | undefined;
  }
) {
  let lotId = input.lotId?.trim();
  let lotCode = input.lotCode?.trim();
  let suppliedSignature = input.qrSignature?.trim();

  if (input.rawQrPayload) {
    const raw = input.rawQrPayload.trim();
    const parts = raw.split('|').map((p) => p.trim());
    if (parts.length >= 4) {
      lotId = lotId || parts[0];
      suppliedSignature = suppliedSignature || parts[3];
    } else if (parts.length === 2) {
      lotCode = lotCode || parts[0];
      suppliedSignature = suppliedSignature || parts[1];
    } else if (!lotId && !lotCode) {
      lotCode = raw;
    }
  }

  return db.transaction(async (tx) => {
    const { lot, allocations } = await fetchLotGatePassDetailsInTx(tx, claims.tenantId, {
      lotId,
      lotCode,
    });
    if (!lot) {
      throw new AppError(
        'NOT_FOUND',
        `Lot "${lotId ?? lotCode ?? 'unknown'}" not found in this harbour`,
        404
      );
    }

    const expectedSignature = signLotQrPayload(
      lot.lot_id,
      lot.vessel_id,
      BigInt(lot.net_grams),
      config.QR_HMAC_SECRET
    );
    const storedSignatureValid = timingSafeHexMatch(lot.qr_signature, expectedSignature);
    const suppliedSignatureValid = suppliedSignature
      ? timingSafeHexMatch(suppliedSignature, expectedSignature) ||
        timingSafeHexMatch(suppliedSignature, lot.qr_signature)
      : true;
    const cryptographicSignatureValid = suppliedSignature
      ? timingSafeHexMatch(suppliedSignature, expectedSignature)
      : storedSignatureValid;

    const boxesAllocated = lot.total_boxes - lot.available_boxes;
    let verdict:
      | 'CLEARED_FOR_GATE_EXIT'
      | 'HOLD_PENDING_AUCTION'
      | 'HOLD_PENDING_INSPECTION'
      | 'HOLD_UNFIT_S21'
      | 'SIGNATURE_INVALID';
    let reason: string;

    if (!suppliedSignatureValid || (suppliedSignature && !cryptographicSignatureValid)) {
      verdict = 'SIGNATURE_INVALID';
      reason = 'HMAC-SHA256 dockside QR signature failed cryptographic verification.';
    } else if (lot.inspection_grade === 'REJECTED_UNFIT' || lot.status === 'BLOCKED_UNFIT') {
      verdict = 'HOLD_UNFIT_S21';
      reason = `Lot ${lot.lot_code} is blocked under Kerala Act 16 of 2021 §21 (REJECTED_UNFIT).`;
    } else if (lot.status === 'WEIGHED_PENDING_INSPECTION') {
      verdict = 'HOLD_PENDING_INSPECTION';
      reason = `Lot ${lot.lot_code} has not cleared §21 quality inspection yet.`;
    } else if (boxesAllocated <= 0 || allocations.length === 0) {
      verdict = 'HOLD_PENDING_AUCTION';
      reason = `Lot ${lot.lot_code} has no settled auction allocation yet (${lot.available_boxes}/${lot.total_boxes} boxes unsold).`;
    } else {
      verdict = 'CLEARED_FOR_GATE_EXIT';
      reason = `Cryptographically verified: ${boxesAllocated}/${lot.total_boxes} boxes settled across ${allocations.length} double-entry allocation(s).`;
    }

    await auditInTx(tx, {
      tenantId: claims.tenantId,
      actorUserId: claims.sub,
      actorRole: claims.role,
      actionCode: 'GATE_PASS_QR_VERIFIED',
      targetType: 'LOT',
      targetId: lot.lot_id,
      details: {
        lotCode: lot.lot_code,
        verdict,
        cryptographicSignatureValid,
        storedSignatureValid,
        boxesAllocated,
        allocationCount: allocations.length,
      },
    });

    return {
      verdict,
      clearedForExit: verdict === 'CLEARED_FOR_GATE_EXIT',
      reason,
      cryptographicSignatureValid,
      storedSignatureValid,
      lot: {
        lotId: lot.lot_id,
        lotCode: lot.lot_code,
        vesselNameEn: lot.vessel_name_en,
        registrationNo: lot.registration_no,
        speciesNameEn: lot.species_name_en,
        totalBoxes: lot.total_boxes,
        availableBoxes: lot.available_boxes,
        boxesAllocated,
        netGrams: lot.net_grams,
        status: lot.status,
        inspectionGrade: lot.inspection_grade,
        coreTempC: lot.core_temp_c,
      },
      allocations: allocations.map((a) => ({
        allocationId: a.allocation_id,
        buyerId: a.buyer_id,
        buyerName: a.buyer_name,
        paddleNo: a.paddle_no,
        boxesAllocated: a.boxes_allocated,
        hammerPaise: a.hammer_paise,
        journalId: a.journal_id,
        createdAt: a.created_at,
      })),
      verifiedAt: new Date().toISOString(),
    };
  });
}
