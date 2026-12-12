import type { DbPort } from '@server/ports/db.ts';
import type { InspectionGrade } from '@shared/ids.ts';
import { DEFAULT_HARBOUR_TIMEZONE } from '@shared/domain/business-date.ts';

export async function fetchLotsKeysetPage(
  db: DbPort,
  params: {
    tenantId: string;
    limitPlusOne: number;
    cursor?: { ts: string; id: string } | null | undefined;
    status?: string | undefined;
    vesselId?: string | undefined;
    speciesId?: string | undefined;
    fishermanId?: string | undefined;
    businessDate?: string | undefined;
    floorId?: string | undefined;
  }
) {
  const conditions: string[] = ['tenant_id = $1'];
  const values: unknown[] = [params.tenantId];

  if (params.status) {
    values.push(params.status);
    conditions.push(`status = $${values.length}`);
  }
  if (params.vesselId) {
    values.push(params.vesselId);
    conditions.push(`vessel_id = $${values.length}`);
  }
  if (params.speciesId) {
    values.push(params.speciesId);
    conditions.push(`species_id = $${values.length}`);
  }
  if (params.fishermanId) {
    values.push(params.fishermanId);
    conditions.push(`fisherman_id = $${values.length}`);
  }
  if (params.businessDate) {
    values.push(params.businessDate);
    conditions.push(`business_date = $${values.length}`);
  }
  if (params.floorId) {
    values.push(params.floorId);
    conditions.push(`(floor_id = $${values.length} OR floor_id IS NULL)`);
  }
  if (params.cursor) {
    values.push(params.cursor.ts, params.cursor.id);
    conditions.push(
      `(created_at, lot_id) < ($${values.length - 1}, $${values.length})`
    );
  }

  values.push(params.limitPlusOne);
  const res = await db.query<Record<string, unknown>>(
    `SELECT * FROM auction.lots
     WHERE ${conditions.join(' AND ')}
     ORDER BY created_at DESC, lot_id DESC
     LIMIT $${values.length}`,
    values
  );
  return res.rows;
}

export async function fetchOpenLotsForBusinessDayPage(
  db: DbPort,
  params: {
    tenantId: string;
    statuses: ReadonlyArray<string>;
    businessDate?: string | undefined;
    floorId?: string | undefined;
    speciesId?: string | undefined;
    fishermanId?: string | undefined;
    cursor?: { ts: string; id: string } | null | undefined;
    limitPlusOne: number;
  }
): Promise<{
  rows: ReadonlyArray<Record<string, unknown>>;
  totalCount: number;
}> {
  const baseConds: string[] = ['tenant_id = $1', 'status = ANY($2::text[])'];
  const baseVals: unknown[] = [params.tenantId, [...params.statuses]];

  if (params.businessDate) {
    baseVals.push(params.businessDate);
    baseConds.push(`business_date = $${baseVals.length}`);
  }
  if (params.floorId) {
    baseVals.push(params.floorId);
    baseConds.push(`(floor_id = $${baseVals.length} OR floor_id IS NULL)`);
  }
  if (params.speciesId) {
    baseVals.push(params.speciesId);
    baseConds.push(`species_id = $${baseVals.length}`);
  }
  if (params.fishermanId) {
    baseVals.push(params.fishermanId);
    baseConds.push(`fisherman_id = $${baseVals.length}`);
  }

  const countRes = await db.query<{ cnt: number }>(
    `SELECT COUNT(*)::int AS cnt FROM auction.lots WHERE ${baseConds.join(' AND ')}`,
    baseVals
  );

  const pageConds = [...baseConds];
  const pageVals = [...baseVals];
  if (params.cursor) {
    pageVals.push(params.cursor.ts, params.cursor.id);
    pageConds.push(
      `(created_at, lot_id) < ($${pageVals.length - 1}, $${pageVals.length})`
    );
  }
  pageVals.push(params.limitPlusOne);

  const rowsRes = await db.query<Record<string, unknown>>(
    `SELECT * FROM auction.lots
     WHERE ${pageConds.join(' AND ')}
     ORDER BY created_at DESC, lot_id DESC
     LIMIT $${pageVals.length}`,
    pageVals
  );

  return {
    rows: rowsRes.rows,
    totalCount: countRes.rows[0]?.cnt ?? 0,
  };
}

export async function fetchSupervisorPinsInTx(tx: DbPort, tenantId: string) {
  const res = await tx.query<{
    pin_code: string | null;
    supervisor_pin_hash: string | null;
  }>(
    `SELECT pin_code, supervisor_pin_hash
     FROM core.users
     WHERE tenant_id = $1 AND role IN ('WEIGHING_OPERATOR', 'HARBOUR_ADMIN', 'SUPER_ADMIN') AND is_active = true`,
    [tenantId]
  );
  return res.rows;
}

export async function fetchVesselOwnerInTx(
  tx: DbPort,
  tenantId: string,
  vesselId: string
) {
  const res = await tx.query<{ owner_fisherman_id: string }>(
    `SELECT owner_fisherman_id FROM harbour.vessels WHERE vessel_id = $1 AND tenant_id = $2`,
    [vesselId, tenantId]
  );
  return res.rows[0] ?? null;
}

export async function getTenantShortCodeInTx(
  tx: DbPort,
  tenantId: string
): Promise<string> {
  const res = await tx.query<{ short_code: string | null }>(
    `SELECT short_code FROM core.tenants WHERE tenant_id = $1`,
    [tenantId]
  );
  const code = res.rows[0]?.short_code;
  if (code && code.trim()) {
    return code.trim().toUpperCase();
  }
  const fallback = tenantId.replace(/[^a-zA-Z0-9]/g, '').slice(0, 4).toUpperCase();
  return fallback.length >= 2 ? fallback : 'HRB';
}

export async function getTenantShortCodeAndTimezoneInTx(
  tx: DbPort,
  tenantId: string
): Promise<{ shortCode: string; timezone: string }> {
  const res = await tx.query<{ short_code: string | null; timezone: string | null }>(
    `SELECT short_code, COALESCE(timezone, 'Asia/Kolkata') AS timezone
     FROM core.tenants WHERE tenant_id = $1`,
    [tenantId]
  );
  const rawCode = res.rows[0]?.short_code?.trim();
  const fallback = tenantId.replace(/[^a-zA-Z0-9]/g, '').slice(0, 4).toUpperCase();
  return {
    shortCode: rawCode ? rawCode.toUpperCase() : fallback.length >= 2 ? fallback : 'HRB',
    timezone: res.rows[0]?.timezone?.trim() || DEFAULT_HARBOUR_TIMEZONE,
  };
}

export async function getNextDailyLotSeqInTx(
  tx: DbPort,
  tenantId: string,
  dayCode: string
): Promise<number> {
  const res = await tx.query<{ next_seq: number }>(
    `INSERT INTO auction.lot_daily_counters (tenant_id, day_code, last_seq, updated_at)
     VALUES ($1, $2, 1, now())
     ON CONFLICT (tenant_id, day_code)
     DO UPDATE SET last_seq = auction.lot_daily_counters.last_seq + 1, updated_at = now()
     RETURNING last_seq AS next_seq`,
    [tenantId, dayCode]
  );
  return Number(res.rows[0]?.next_seq ?? 1);
}

export async function countTenantLotsInTx(
  tx: DbPort,
  tenantId: string
): Promise<number> {
  const res = await tx.query<{ cnt: number }>(
    `SELECT COUNT(*)::int AS cnt FROM auction.lots WHERE tenant_id = $1`,
    [tenantId]
  );
  return res.rows[0]?.cnt ?? 0;
}

export async function insertWeighedLotInTx(
  tx: DbPort,
  params: {
    lotId: string;
    tenantId: string;
    lotCode: string;
    vesselId: string;
    fishermanId: string;
    speciesId: string;
    totalBoxes: number;
    netGrams: string;
    coreTempC: number;
    weighedByUserId: string;
    weightSource: 'MANUAL' | 'BLE_SCALE';
    qrSignature: string;
    nowIso: string;
    businessDate?: string | undefined;
    floorId?: string | null | undefined;
    inspectionNotes?: string;
  }
): Promise<void> {
  await tx.query(
    `INSERT INTO auction.lots (
      lot_id, tenant_id, lot_code, vessel_id, fisherman_id, species_id,
      sale_unit_type, total_boxes, available_boxes, net_grams, available_grams,
      core_temp_c, inspection_grade, inspection_notes, inspected_by_user_id, weighed_by_user_id,
      weight_source, qr_signature, status, business_date, floor_id, created_at
    ) VALUES (
      $1, $2, $3, $4, $5, $6,
      'BOX', $7, $7, $8, $8,
      $9, NULL, $10, NULL, $11,
      $12, $13, 'WEIGHED_PENDING_INSPECTION', $14, $15, $16
    )`,
    [
      params.lotId,
      params.tenantId,
      params.lotCode,
      params.vesselId,
      params.fishermanId,
      params.speciesId,
      params.totalBoxes,
      params.netGrams,
      params.coreTempC,
      params.inspectionNotes ??
        'Weighed at dockside terminal; awaiting quality inspection',
      params.weighedByUserId,
      params.weightSource,
      params.qrSignature,
      params.businessDate ?? null,
      params.floorId ?? null,
      params.nowIso,
    ]
  );
}

export async function lockLotForInspectionInTx(
  tx: DbPort,
  tenantId: string,
  lotId: string
) {
  const res = await tx.query<{
    lot_id: string;
    lot_code: string;
    status: string;
    weighed_by_user_id: string | null;
  }>(
    `SELECT lot_id, lot_code, status, weighed_by_user_id
     FROM auction.lots
     WHERE lot_id = $1 AND tenant_id = $2
     FOR UPDATE`,
    [lotId, tenantId]
  );
  return res.rows[0] ?? null;
}

export interface LotLifecycleRow {
  readonly lot_id: string;
  readonly lot_code: string;
  readonly vessel_id: string;
  readonly fisherman_id: string;
  readonly status: string;
  readonly total_boxes: number;
  readonly available_boxes: number;
  readonly net_grams: string;
  readonly available_grams: string;
  readonly original_net_grams: string | null;
  readonly void_requested_by_user_id: string | null;
  readonly void_reason: string | null;
}

export async function lockLotForLifecycleInTx(
  tx: DbPort,
  tenantId: string,
  lotId: string
): Promise<LotLifecycleRow | null> {
  const res = await tx.query<LotLifecycleRow>(
    `SELECT lot_id, lot_code, vessel_id, fisherman_id, status,
            total_boxes, available_boxes, net_grams::text AS net_grams,
            available_grams::text AS available_grams,
            original_net_grams::text AS original_net_grams,
            void_requested_by_user_id, void_reason
     FROM auction.lots
     WHERE lot_id = $1 AND tenant_id = $2
     FOR UPDATE`,
    [lotId, tenantId]
  );
  return res.rows[0] ?? null;
}

export async function markLotVoidRequestedInTx(
  tx: DbPort,
  params: {
    tenantId: string;
    lotId: string;
    requestedByUserId: string;
    reason: string;
    nowIso: string;
  }
): Promise<void> {
  await tx.query(
    `UPDATE auction.lots
     SET void_requested_by_user_id = $1,
         void_requested_at = $2,
         void_reason = $3
     WHERE tenant_id = $4 AND lot_id = $5`,
    [params.requestedByUserId, params.nowIso, params.reason, params.tenantId, params.lotId]
  );
}

export async function markLotVoidedInTx(
  tx: DbPort,
  params: {
    tenantId: string;
    lotId: string;
    approvedByUserId: string;
    reason: string;
    nowIso: string;
  }
): Promise<void> {
  await tx.query(
    `UPDATE auction.lots
     SET status = 'VOIDED',
         available_boxes = 0,
         available_grams = 0,
         void_approved_by_user_id = $1,
         void_reason = COALESCE(void_reason, $2),
         voided_at = $3
     WHERE tenant_id = $4 AND lot_id = $5`,
    [params.approvedByUserId, params.reason, params.nowIso, params.tenantId, params.lotId]
  );
  await tx.query(
    `UPDATE auction.floors
     SET active_lot_id = NULL, dutch_started_at = NULL, dutch_stopped_at = NULL, updated_at = $1
     WHERE tenant_id = $2 AND active_lot_id = $3`,
    [params.nowIso, params.tenantId, params.lotId]
  );
}

export async function markLotWithdrawnInTx(
  tx: DbPort,
  params: {
    tenantId: string;
    lotId: string;
    withdrawnByUserId: string;
    reason: string;
    nowIso: string;
  }
): Promise<void> {
  await tx.query(
    `UPDATE auction.lots
     SET status = 'WITHDRAWN',
         available_boxes = 0,
         available_grams = 0,
         withdrawn_by_user_id = $1,
         withdrawn_at = $2,
         withdrawn_reason = $3
     WHERE tenant_id = $4 AND lot_id = $5`,
    [params.withdrawnByUserId, params.nowIso, params.reason, params.tenantId, params.lotId]
  );
  await tx.query(
    `UPDATE auction.floors
     SET active_lot_id = NULL, dutch_started_at = NULL, dutch_stopped_at = NULL, updated_at = $1
     WHERE tenant_id = $2 AND active_lot_id = $3`,
    [params.nowIso, params.tenantId, params.lotId]
  );
}

export async function updateLotWeightInTx(
  tx: DbPort,
  params: {
    tenantId: string;
    lotId: string;
    newNetGrams: string;
    newTotalBoxes: number;
    newQrSignature: string;
    correctedByUserId: string;
    reason: string;
    nowIso: string;
  }
): Promise<void> {
  await tx.query(
    `UPDATE auction.lots
     SET original_net_grams = COALESCE(original_net_grams, net_grams),
         net_grams = $1,
         available_grams = $1,
         total_boxes = $2,
         available_boxes = $2,
         qr_signature = $3,
         weight_corrected_at = $4,
         weight_corrected_by_user_id = $5,
         weight_correction_reason = $6
     WHERE tenant_id = $7 AND lot_id = $8`,
    [
      params.newNetGrams,
      params.newTotalBoxes,
      params.newQrSignature,
      params.nowIso,
      params.correctedByUserId,
      params.reason,
      params.tenantId,
      params.lotId,
    ]
  );
}

export async function findLotStatusForReprintInTx(
  tx: DbPort,
  tenantId: string,
  lotId: string
): Promise<{ lot_id: string; lot_code: string; status: string; void_reason: string | null } | null> {
  const res = await tx.query<{
    lot_id: string;
    lot_code: string;
    status: string;
    void_reason: string | null;
  }>(
    `SELECT lot_id, lot_code, status, void_reason
     FROM auction.lots WHERE tenant_id = $1 AND lot_id = $2 LIMIT 1`,
    [tenantId, lotId]
  );
  return res.rows[0] ?? null;
}

export async function countLotAllocationsInTx(
  tx: DbPort,
  tenantId: string,
  lotId: string
): Promise<number> {
  const res = await tx.query<{ cnt: number }>(
    `SELECT COUNT(*)::int AS cnt FROM auction.sale_allocations WHERE lot_id = $1 AND tenant_id = $2`,
    [lotId, tenantId]
  );
  return res.rows[0]?.cnt ?? 0;
}

export async function updateLotInspectionInTx(
  tx: DbPort,
  params: {
    tenantId: string;
    lotId: string;
    grade: InspectionGrade;
    coreTempC: number;
    notes: string;
    inspectedByUserId: string;
    newStatus: string;
  }
) {
  const res = await tx.query<{ lot_id: string; status: string }>(
    `UPDATE auction.lots
     SET inspection_grade = $1, core_temp_c = $2, inspection_notes = $3,
         inspected_by_user_id = $4, status = $5
     WHERE lot_id = $6 AND tenant_id = $7
     RETURNING lot_id, status`,
    [
      params.grade,
      params.coreTempC,
      params.notes,
      params.inspectedByUserId,
      params.newStatus,
      params.lotId,
      params.tenantId,
    ]
  );
  return res.rows[0]!;
}

export interface GatePassLotRow {
  readonly lot_id: string;
  readonly lot_code: string;
  readonly vessel_id: string;
  readonly vessel_name_en: string;
  readonly registration_no: string;
  readonly species_id: string;
  readonly species_name_en: string;
  readonly total_boxes: number;
  readonly available_boxes: number;
  readonly net_grams: string;
  readonly status: string;
  readonly inspection_grade: string | null;
  readonly core_temp_c: number | null;
  readonly qr_signature: string;
  readonly created_at: string;
}

export async function fetchLotGatePassDetailsInTx(
  tx: DbPort,
  tenantId: string,
  lookup: { lotId?: string | undefined; lotCode?: string | undefined }
): Promise<{
  lot: GatePassLotRow | null;
  allocations: ReadonlyArray<{
    allocation_id: string;
    buyer_id: string;
    buyer_name: string;
    paddle_no: number;
    boxes_allocated: number;
    hammer_paise: string;
    journal_id: string;
    created_at: string;
  }>;
}> {
  const lotRes = lookup.lotId
    ? await tx.query<GatePassLotRow>(
        `SELECT l.lot_id, l.lot_code, l.vessel_id, v.vessel_name_en, v.registration_no,
                l.species_id, s.name_en AS species_name_en, l.total_boxes, l.available_boxes,
                l.net_grams::text AS net_grams, l.status, l.inspection_grade, l.core_temp_c,
                l.qr_signature, l.created_at
         FROM auction.lots l
         JOIN harbour.vessels v ON v.vessel_id = l.vessel_id AND v.tenant_id = l.tenant_id
         JOIN harbour.species s ON s.species_id = l.species_id AND s.tenant_id = l.tenant_id
         WHERE l.tenant_id = $1 AND l.lot_id = $2
         LIMIT 1`,
        [tenantId, lookup.lotId]
      )
    : await tx.query<GatePassLotRow>(
        `SELECT l.lot_id, l.lot_code, l.vessel_id, v.vessel_name_en, v.registration_no,
                l.species_id, s.name_en AS species_name_en, l.total_boxes, l.available_boxes,
                l.net_grams::text AS net_grams, l.status, l.inspection_grade, l.core_temp_c,
                l.qr_signature, l.created_at
         FROM auction.lots l
         JOIN harbour.vessels v ON v.vessel_id = l.vessel_id AND v.tenant_id = l.tenant_id
         JOIN harbour.species s ON s.species_id = l.species_id AND s.tenant_id = l.tenant_id
         WHERE l.tenant_id = $1 AND UPPER(l.lot_code) = UPPER($2)
         LIMIT 1`,
        [tenantId, lookup.lotCode ?? '']
      );

  const lot = lotRes.rows[0] ?? null;
  if (!lot) return { lot: null, allocations: [] };

  const allocRes = await tx.query<{
    allocation_id: string;
    buyer_id: string;
    buyer_name: string;
    paddle_no: number;
    boxes_allocated: number;
    hammer_paise: string;
    journal_id: string;
    created_at: string;
  }>(
    `SELECT a.allocation_id, a.buyer_id, b.buyer_name, b.paddle_no,
            a.boxes_allocated, a.hammer_paise::text AS hammer_paise,
            a.journal_id, a.created_at
     FROM auction.sale_allocations a
     JOIN harbour.buyers b ON b.buyer_id = a.buyer_id AND b.tenant_id = a.tenant_id
     WHERE a.tenant_id = $1 AND a.lot_id = $2
     ORDER BY a.allocation_seq ASC`,
    [tenantId, lot.lot_id]
  );

  return { lot, allocations: allocRes.rows };
}
