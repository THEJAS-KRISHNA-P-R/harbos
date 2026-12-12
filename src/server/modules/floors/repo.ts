import type { DbPort } from '@server/ports/db.ts';
import type { AuctionMode, FloorEnforcement } from '@shared/ids.ts';
import type {
  AuctionFloorRow,
  FloorBidRecord,
  FloorBuyerRow,
  FloorLotRuleRow,
  OpenFloorSessionRow,
  UnsoldLotPolicy,
  UnsoldLotSummaryItem,
} from './types.ts';

export type {
  AuctionFloorRow,
  FloorBidRecord,
  FloorBuyerRow,
  FloorLotRuleRow,
  OpenFloorSessionRow,
  UnsoldLotPolicy,
  UnsoldLotSummaryItem,
};

const FLOOR_SELECT = `floor_id, tenant_id, floor_code, name_en, name_ml, active_lot_id, auction_mode,
  min_bid_increment_paise::text AS min_bid_increment_paise,
  dutch_start_price_paise::text AS dutch_start_price_paise,
  dutch_floor_price_paise::text AS dutch_floor_price_paise,
  dutch_step_paise::text AS dutch_step_paise,
  dutch_interval_sec, dutch_started_at, dutch_stopped_at, dutch_winner_bid_id,
  is_active, created_at, updated_at`;

const BID_SELECT = `bid_id, tenant_id, floor_id, lot_id, buyer_id, paddle_no, buyer_name,
  boxes_requested, price_per_kg_paise::text AS price_per_kg_paise,
  hold_paise::text AS hold_paise, status, submitted_by_user_id,
  submitted_by_name, created_at, resolved_at`;

export function primaryFloorIdForTenant(tenantId: string): string {
  return `FLR-${tenantId}-01`;
}

export async function ensurePrimaryAuctionFloorInTx(
  tx: DbPort,
  tenantId: string,
  nowIso: string
): Promise<AuctionFloorRow> {
  const floorId = primaryFloorIdForTenant(tenantId);
  await tx.query(
    `INSERT INTO auction.floors (
       floor_id, tenant_id, floor_code, name_en, name_ml,
       auction_mode, min_bid_increment_paise, dutch_interval_sec,
       is_active, created_at, updated_at
     ) VALUES ($1, $2, 'PIT-01', 'Main Auction Pit 1', 'പ്രധാന ലേല തട്ട് 1', 'PHYSICAL_SHOUT', 1000, 3, true, $3, $3)
     ON CONFLICT (floor_id) DO NOTHING`,
    [floorId, tenantId, nowIso]
  );
  const res = await tx.query<AuctionFloorRow>(
    `SELECT ${FLOOR_SELECT} FROM auction.floors WHERE tenant_id = $1 AND floor_id = $2 LIMIT 1`,
    [tenantId, floorId]
  );
  return res.rows[0]!;
}

export async function listAuctionFloorsForTenant(
  db: DbPort,
  tenantId: string
): Promise<ReadonlyArray<AuctionFloorRow>> {
  const res = await db.query<AuctionFloorRow>(
    `SELECT ${FLOOR_SELECT} FROM auction.floors
     WHERE tenant_id = $1 AND is_active = true
     ORDER BY floor_code ASC, floor_id ASC`,
    [tenantId]
  );
  return res.rows;
}

export async function fetchAuctionFloorById(
  db: DbPort,
  tenantId: string,
  floorId?: string | undefined
): Promise<AuctionFloorRow | null> {
  if (floorId) {
    const res = await db.query<AuctionFloorRow>(
      `SELECT ${FLOOR_SELECT} FROM auction.floors
       WHERE tenant_id = $1 AND floor_id = $2 AND is_active = true LIMIT 1`,
      [tenantId, floorId]
    );
    return res.rows[0] ?? null;
  }
  const primaryRes = await db.query<AuctionFloorRow>(
    `SELECT ${FLOOR_SELECT} FROM auction.floors
     WHERE tenant_id = $1 AND is_active = true
     ORDER BY CASE WHEN floor_id = $2 THEN 0 ELSE 1 END, floor_code ASC
     LIMIT 1`,
    [tenantId, primaryFloorIdForTenant(tenantId)]
  );
  return primaryRes.rows[0] ?? null;
}

export async function lockAuctionFloorInTx(
  tx: DbPort,
  tenantId: string,
  floorId: string | undefined,
  nowIso: string
): Promise<AuctionFloorRow | null> {
  if (!floorId) {
    await ensurePrimaryAuctionFloorInTx(tx, tenantId, nowIso);
  }
  const targetFloorId = floorId ?? primaryFloorIdForTenant(tenantId);
  const res = await tx.query<AuctionFloorRow>(
    `SELECT ${FLOOR_SELECT} FROM auction.floors
     WHERE tenant_id = $1 AND floor_id = $2 AND is_active = true
     FOR UPDATE`,
    [tenantId, targetFloorId]
  );
  return res.rows[0] ?? null;
}

export async function insertAuctionFloorInTx(
  tx: DbPort,
  params: {
    floorId: string;
    tenantId: string;
    floorCode: string;
    nameEn: string;
    nameMl: string;
    auctionMode: AuctionMode;
    minBidIncrementPaise: string;
    nowIso: string;
  }
): Promise<AuctionFloorRow> {
  const res = await tx.query<AuctionFloorRow>(
    `INSERT INTO auction.floors (
       floor_id, tenant_id, floor_code, name_en, name_ml,
       auction_mode, min_bid_increment_paise, dutch_interval_sec,
       is_active, created_at, updated_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, 3, true, $8, $8)
     RETURNING ${FLOOR_SELECT}`,
    [
      params.floorId,
      params.tenantId,
      params.floorCode,
      params.nameEn,
      params.nameMl,
      params.auctionMode,
      params.minBidIncrementPaise,
      params.nowIso,
    ]
  );
  return res.rows[0]!;
}

export async function updateAuctionFloorStateInTx(
  tx: DbPort,
  params: {
    tenantId: string;
    floorId: string;
    activeLotId: string | null;
    auctionMode: AuctionMode;
    minBidIncrementPaise?: string | undefined;
    dutchStartPricePaise: string | null;
    dutchFloorPricePaise: string | null;
    dutchStepPaise: string | null;
    dutchIntervalSec: number;
    dutchStartedAt: string | null;
    dutchStoppedAt: string | null;
    dutchWinnerBidId: string | null;
    updatedAt: string;
  }
): Promise<AuctionFloorRow> {
  const res = await tx.query<AuctionFloorRow>(
    `UPDATE auction.floors
     SET active_lot_id = $1, auction_mode = $2,
         min_bid_increment_paise = COALESCE($3, min_bid_increment_paise),
         dutch_start_price_paise = $4, dutch_floor_price_paise = $5,
         dutch_step_paise = $6, dutch_interval_sec = $7,
         dutch_started_at = $8, dutch_stopped_at = $9,
         dutch_winner_bid_id = $10, updated_at = $11
     WHERE tenant_id = $12 AND floor_id = $13
     RETURNING ${FLOOR_SELECT}`,
    [
      params.activeLotId,
      params.auctionMode,
      params.minBidIncrementPaise ?? null,
      params.dutchStartPricePaise,
      params.dutchFloorPricePaise,
      params.dutchStepPaise,
      params.dutchIntervalSec,
      params.dutchStartedAt,
      params.dutchStoppedAt,
      params.dutchWinnerBidId,
      params.updatedAt,
      params.tenantId,
      params.floorId,
    ]
  );
  return res.rows[0]!;
}

export async function syncLegacyLiveFloorStateInTx(
  tx: DbPort,
  floor: AuctionFloorRow
): Promise<void> {
  await tx.query(
    `INSERT INTO auction.live_floor_state (
       tenant_id, active_lot_id, auction_mode, dutch_start_price_paise,
       dutch_step_paise, dutch_interval_sec, dutch_started_at, updated_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     ON CONFLICT (tenant_id) DO UPDATE SET
       active_lot_id = EXCLUDED.active_lot_id,
       auction_mode = EXCLUDED.auction_mode,
       dutch_start_price_paise = EXCLUDED.dutch_start_price_paise,
       dutch_step_paise = EXCLUDED.dutch_step_paise,
       dutch_interval_sec = EXCLUDED.dutch_interval_sec,
       dutch_started_at = EXCLUDED.dutch_started_at,
       updated_at = EXCLUDED.updated_at`,
    [
      floor.tenant_id,
      floor.active_lot_id,
      floor.auction_mode,
      floor.dutch_start_price_paise,
      floor.dutch_step_paise,
      floor.dutch_interval_sec,
      floor.dutch_started_at,
      floor.updated_at,
    ]
  );
}

export async function fetchActiveBidsForFloor(
  db: DbPort,
  tenantId: string,
  floorId: string,
  activeLotId: string | null
): Promise<ReadonlyArray<FloorBidRecord>> {
  const isPrimary = floorId === primaryFloorIdForTenant(tenantId);
  if (activeLotId) {
    const res = await db.query<FloorBidRecord>(
      `SELECT ${BID_SELECT} FROM auction.live_floor_bids
       WHERE tenant_id = $1 AND lot_id = $2 AND status = 'ACTIVE'
         AND (floor_id = $3 OR ($4::boolean AND floor_id IS NULL))
       ORDER BY price_per_kg_paise DESC, created_at DESC LIMIT 20`,
      [tenantId, activeLotId, floorId, isPrimary]
    );
    return res.rows;
  }
  const res = await db.query<FloorBidRecord>(
    `SELECT ${BID_SELECT} FROM auction.live_floor_bids
     WHERE tenant_id = $1 AND status = 'ACTIVE'
       AND (floor_id = $2 OR ($3::boolean AND floor_id IS NULL))
     ORDER BY price_per_kg_paise DESC, created_at DESC LIMIT 20`,
    [tenantId, floorId, isPrimary]
  );
  return res.rows;
}

export async function findOpenSessionForFloorInTx(
  tx: DbPort,
  tenantId: string,
  floorId: string
): Promise<OpenFloorSessionRow | null> {
  const isPrimary = floorId === primaryFloorIdForTenant(tenantId);
  const res = await tx.query<OpenFloorSessionRow>(
    `SELECT session_id, session_code, floor_id, auction_mode, status, fencing_token
     FROM auction.sessions
     WHERE tenant_id = $1 AND status = 'OPEN'
       AND (floor_id = $2 OR ($3::boolean AND floor_id IS NULL))
     ORDER BY session_id DESC LIMIT 1`,
    [tenantId, floorId, isPrimary]
  );
  return res.rows[0] ?? null;
}

export async function lockFloorLotWithRulesInTx(
  tx: DbPort,
  tenantId: string,
  lotId: string
): Promise<FloorLotRuleRow | null> {
  const res = await tx.query<FloorLotRuleRow>(
    `SELECT lot_id, lot_code, species_id, status, total_boxes, available_boxes,
            net_grams::text AS net_grams, inspection_grade, floor_id
     FROM auction.lots WHERE tenant_id = $1 AND lot_id = $2 FOR UPDATE`,
    [tenantId, lotId]
  );
  return res.rows[0] ?? null;
}

export async function fetchLotSpeciesId(
  db: DbPort,
  tenantId: string,
  lotId: string
): Promise<string | null> {
  const res = await db.query<{ species_id: string }>(
    `SELECT species_id FROM auction.lots WHERE tenant_id = $1 AND lot_id = $2 LIMIT 1`,
    [tenantId, lotId]
  );
  return res.rows[0]?.species_id ?? null;
}

export async function fetchSpeciesAndTenantFloorRules(
  db: DbPort,
  tenantId: string,
  speciesId: string
): Promise<{
  floorEnforcement: FloorEnforcement;
  speciesFloorPaisePerKg: bigint;
  unsoldLotPolicy: UnsoldLotPolicy;
}> {
  const [tenantRes, speciesRes] = await Promise.all([
    db.query<{ floor_enforcement: FloorEnforcement; unsold_lot_policy: UnsoldLotPolicy }>(
      `SELECT floor_enforcement, unsold_lot_policy FROM core.tenants WHERE tenant_id = $1 LIMIT 1`,
      [tenantId]
    ),
    db.query<{ floor_price_paise_per_kg: string }>(
      `SELECT floor_price_paise_per_kg::text AS floor_price_paise_per_kg
       FROM harbour.species WHERE tenant_id = $1 AND species_id = $2 LIMIT 1`,
      [tenantId, speciesId]
    ),
  ]);
  return {
    floorEnforcement: tenantRes.rows[0]?.floor_enforcement ?? 'WARN',
    speciesFloorPaisePerKg: BigInt(speciesRes.rows[0]?.floor_price_paise_per_kg ?? '0'),
    unsoldLotPolicy: tenantRes.rows[0]?.unsold_lot_policy ?? 'CARRY_OVER',
  };
}

export async function fetchTenantUnsoldPolicyInTx(
  tx: DbPort,
  tenantId: string
): Promise<UnsoldLotPolicy> {
  const res = await tx.query<{ unsold_lot_policy: UnsoldLotPolicy }>(
    `SELECT unsold_lot_policy FROM core.tenants WHERE tenant_id = $1 LIMIT 1`,
    [tenantId]
  );
  return res.rows[0]?.unsold_lot_policy ?? 'CARRY_OVER';
}

export async function fetchHighestActiveBidOnFloorLotInTx(
  tx: DbPort,
  tenantId: string,
  floorId: string,
  lotId: string
): Promise<bigint | null> {
  const isPrimary = floorId === primaryFloorIdForTenant(tenantId);
  const res = await tx.query<{ max_price: string | null }>(
    `SELECT MAX(price_per_kg_paise)::text AS max_price
     FROM auction.live_floor_bids
     WHERE tenant_id = $1 AND lot_id = $2 AND status = 'ACTIVE'
       AND (floor_id = $3 OR ($4::boolean AND floor_id IS NULL))`,
    [tenantId, lotId, floorId, isPrimary]
  );
  return res.rows[0]?.max_price ? BigInt(res.rows[0].max_price) : null;
}

export async function lockFloorBuyerInTx(
  tx: DbPort,
  tenantId: string,
  buyerId: string
): Promise<FloorBuyerRow | null> {
  const res = await tx.query<FloorBuyerRow>(
    `SELECT buyer_id, buyer_name, paddle_no,
            escrow_balance_paise::text AS escrow_balance_paise,
            approved_credit_paise::text AS approved_credit_paise,
            unsettled_payables_paise::text AS unsettled_payables_paise,
            active_holds_paise::text AS active_holds_paise
     FROM harbour.buyers WHERE tenant_id = $1 AND buyer_id = $2 FOR UPDATE`,
    [tenantId, buyerId]
  );
  return res.rows[0] ?? null;
}

export async function lockPriorActiveBuyerBidsOnLotInTx(
  tx: DbPort,
  tenantId: string,
  lotId: string,
  buyerId: string
): Promise<ReadonlyArray<FloorBidRecord>> {
  const res = await tx.query<FloorBidRecord>(
    `SELECT ${BID_SELECT} FROM auction.live_floor_bids
     WHERE tenant_id = $1 AND lot_id = $2 AND buyer_id = $3 AND status = 'ACTIVE'
     FOR UPDATE`,
    [tenantId, lotId, buyerId]
  );
  return res.rows;
}

export async function markFloorBidOutbidInTx(
  tx: DbPort,
  tenantId: string,
  bidId: string,
  resolvedAtIso: string
): Promise<void> {
  await tx.query(
    `UPDATE auction.live_floor_bids SET status = 'OUTBID', resolved_at = $1
     WHERE tenant_id = $2 AND bid_id = $3`,
    [resolvedAtIso, tenantId, bidId]
  );
}

export async function adjustFloorBuyerHoldsInTx(
  tx: DbPort,
  tenantId: string,
  buyerId: string,
  deltaPaise: bigint
): Promise<string> {
  const res = await tx.query<{ active_holds_paise: string }>(
    `UPDATE harbour.buyers
     SET active_holds_paise = GREATEST(0, active_holds_paise + $1)
     WHERE tenant_id = $2 AND buyer_id = $3
     RETURNING active_holds_paise::text AS active_holds_paise`,
    [deltaPaise.toString(), tenantId, buyerId]
  );
  return res.rows[0]?.active_holds_paise ?? '0';
}

export async function insertLiveFloorBidOnFloorInTx(
  tx: DbPort,
  row: Omit<FloorBidRecord, 'resolved_at'> & { readonly floor_id: string }
): Promise<void> {
  await tx.query(
    `INSERT INTO auction.live_floor_bids (
       bid_id, tenant_id, floor_id, lot_id, buyer_id, paddle_no, buyer_name,
       boxes_requested, price_per_kg_paise, hold_paise, status,
       submitted_by_user_id, submitted_by_name, created_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
    [
      row.bid_id,
      row.tenant_id,
      row.floor_id,
      row.lot_id,
      row.buyer_id,
      row.paddle_no,
      row.buyer_name,
      row.boxes_requested,
      row.price_per_kg_paise,
      row.hold_paise,
      row.status,
      row.submitted_by_user_id,
      row.submitted_by_name,
      row.created_at,
    ]
  );
}

export async function markUnsoldLotsOnSessionCloseInTx(
  tx: DbPort,
  params: {
    tenantId: string;
    floorId: string | null;
    policy: UnsoldLotPolicy;
    closedAtIso: string;
  }
): Promise<{
  policy: UnsoldLotPolicy;
  unsoldLotsCount: number;
  unsoldBoxesTotal: number;
  unsoldGramsTotal: string;
  lots: ReadonlyArray<UnsoldLotSummaryItem>;
}> {
  const effectiveFloorId = params.floorId ?? primaryFloorIdForTenant(params.tenantId);
  const isPrimary = effectiveFloorId === primaryFloorIdForTenant(params.tenantId);

  const openRes = await tx.query<{
    lot_id: string;
    lot_code: string;
    status: string;
    total_boxes: number;
    available_boxes: number;
    net_grams: string;
  }>(
    `SELECT lot_id, lot_code, status, total_boxes, available_boxes, net_grams::text AS net_grams
     FROM auction.lots
     WHERE tenant_id = $1 AND status IN ('OPEN_FOR_AUCTION', 'PARTIALLY_SOLD')
       AND available_boxes > 0
       AND (floor_id = $2 OR ($3::boolean AND floor_id IS NULL))
     ORDER BY created_at ASC, lot_id ASC FOR UPDATE`,
    [params.tenantId, effectiveFloorId, isPrimary]
  );

  if (openRes.rows.length === 0) {
    return { policy: params.policy, unsoldLotsCount: 0, unsoldBoxesTotal: 0, unsoldGramsTotal: '0', lots: [] };
  }

  let unsoldBoxesTotal = 0;
  let unsoldGramsTotal = 0n;
  const items: UnsoldLotSummaryItem[] = [];
  for (const row of openRes.rows) {
    const unsoldGrams =
      (BigInt(row.net_grams) * BigInt(row.available_boxes)) / BigInt(Math.max(1, row.total_boxes));
    unsoldBoxesTotal += row.available_boxes;
    unsoldGramsTotal += unsoldGrams;
    items.push({
      lotId: row.lot_id,
      lotCode: row.lot_code,
      availableBoxes: row.available_boxes,
      totalBoxes: row.total_boxes,
      unsoldGrams: unsoldGrams.toString(),
      previousStatus: row.status,
      resolution: params.policy,
    });
  }

  const lotIds = openRes.rows.map((r) => r.lot_id);
  await tx.query(
    `UPDATE auction.lots SET status = 'UNSOLD', unsold_resolution = $1, unsold_at = $2
     WHERE tenant_id = $3 AND lot_id = ANY($4::text[])`,
    [params.policy, params.closedAtIso, params.tenantId, lotIds]
  );
  await tx.query(
    `UPDATE auction.floors
     SET active_lot_id = NULL, dutch_started_at = NULL, dutch_stopped_at = NULL,
         dutch_winner_bid_id = NULL, updated_at = $1
     WHERE tenant_id = $2 AND floor_id = $3 AND active_lot_id = ANY($4::text[])`,
    [params.closedAtIso, params.tenantId, effectiveFloorId, lotIds]
  );

  return {
    policy: params.policy,
    unsoldLotsCount: items.length,
    unsoldBoxesTotal,
    unsoldGramsTotal: unsoldGramsTotal.toString(),
    lots: items,
  };
}

export async function releaseActiveFloorHoldsByFloorInTx(
  tx: DbPort,
  tenantId: string,
  floorId: string | null,
  resolvedAtIso: string
): Promise<{ releasedBids: number; releasedHoldPaise: string }> {
  const effectiveFloorId = floorId ?? primaryFloorIdForTenant(tenantId);
  const isPrimary = effectiveFloorId === primaryFloorIdForTenant(tenantId);

  const activeRes = await tx.query<{ bid_id: string; buyer_id: string; hold_paise: string }>(
    `SELECT bid_id, buyer_id, hold_paise::text AS hold_paise
     FROM auction.live_floor_bids
     WHERE tenant_id = $1 AND status = 'ACTIVE'
       AND (floor_id = $2 OR ($3::boolean AND floor_id IS NULL))
     ORDER BY buyer_id ASC, bid_id ASC FOR UPDATE`,
    [tenantId, effectiveFloorId, isPrimary]
  );
  if (activeRes.rows.length === 0) {
    return { releasedBids: 0, releasedHoldPaise: '0' };
  }

  const byBuyer = new Map<string, bigint>();
  let totalReleased = 0n;
  for (const row of activeRes.rows) {
    const hold = BigInt(row.hold_paise);
    totalReleased += hold;
    byBuyer.set(row.buyer_id, (byBuyer.get(row.buyer_id) ?? 0n) + hold);
  }
  for (const buyerId of [...byBuyer.keys()].sort()) {
    const releaseAmt = byBuyer.get(buyerId) ?? 0n;
    if (releaseAmt > 0n) {
      await adjustFloorBuyerHoldsInTx(tx, tenantId, buyerId, -releaseAmt);
    }
  }
  const bidIds = activeRes.rows.map((r) => r.bid_id);
  await tx.query(
    `UPDATE auction.live_floor_bids SET status = 'RELEASED', resolved_at = $1
     WHERE tenant_id = $2 AND bid_id = ANY($3::text[])`,
    [resolvedAtIso, tenantId, bidIds]
  );
  return { releasedBids: activeRes.rows.length, releasedHoldPaise: totalReleased.toString() };
}
