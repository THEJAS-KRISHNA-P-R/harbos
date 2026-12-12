import type { DbPort } from '@server/ports/db.ts';
import type { AuctionMode } from '@shared/ids.ts';

export async function fetchAllocationsKeysetPage(
  db: DbPort,
  params: {
    tenantId: string;
    limitPlusOne: number;
    cursor?: { ts: string; id: string } | null;
    buyerId?: string | undefined;
    fishermanId?: string | undefined;
    lotId?: string | undefined;
    sessionId?: string | undefined;
  }
) {
  const conditions: string[] = ['a.tenant_id = $1'];
  const values: unknown[] = [params.tenantId];

  if (params.buyerId) {
    values.push(params.buyerId);
    conditions.push(`a.buyer_id = $${values.length}`);
  }
  if (params.fishermanId) {
    values.push(params.fishermanId);
    conditions.push(`l.fisherman_id = $${values.length}`);
  }
  if (params.lotId) {
    values.push(params.lotId);
    conditions.push(`a.lot_id = $${values.length}`);
  }
  if (params.sessionId) {
    values.push(params.sessionId);
    conditions.push(`a.session_id = $${values.length}`);
  }
  if (params.cursor) {
    values.push(params.cursor.ts, params.cursor.id);
    conditions.push(
      `(a.created_at, a.allocation_id) < ($${values.length - 1}, $${values.length})`
    );
  }

  values.push(params.limitPlusOne);
  const joinSql = params.fishermanId
    ? `JOIN auction.lots l ON l.tenant_id = a.tenant_id AND l.lot_id = a.lot_id`
    : '';
  const res = await db.query<Record<string, unknown>>(
    `SELECT a.* FROM auction.sale_allocations a
     ${joinSql}
     WHERE ${conditions.join(' AND ')}
     ORDER BY a.created_at DESC, a.allocation_id DESC
     LIMIT $${values.length}`,
    values
  );
  return res.rows;
}

export interface FloorLotRecord {
  readonly lot_id: string;
  readonly lot_code: string;
  readonly status: string;
  readonly total_boxes: number;
  readonly available_boxes: number;
  readonly net_grams: string;
  readonly inspection_grade: string | null;
}

export interface FloorBuyerRecord {
  readonly buyer_id: string;
  readonly buyer_name: string;
  readonly paddle_no: number;
  readonly escrow_balance_paise: string;
  readonly approved_credit_paise: string;
  readonly unsettled_payables_paise: string;
  readonly active_holds_paise: string;
}

export interface LiveFloorStateRow {
  readonly tenant_id: string;
  readonly active_lot_id: string | null;
  readonly auction_mode: AuctionMode;
  readonly dutch_start_price_paise: string | null;
  readonly dutch_step_paise: string | null;
  readonly dutch_interval_sec: number;
  readonly dutch_started_at: string | null;
  readonly updated_at: string;
}

export interface LiveFloorBidRow {
  readonly bid_id: string;
  readonly tenant_id: string;
  readonly lot_id: string;
  readonly buyer_id: string;
  readonly paddle_no: number;
  readonly buyer_name: string;
  readonly boxes_requested: number;
  readonly price_per_kg_paise: string;
  readonly hold_paise: string;
  readonly status: 'ACTIVE' | 'OUTBID' | 'WON' | 'RELEASED' | 'CANCELLED';
  readonly submitted_by_user_id: string;
  readonly submitted_by_name: string;
  readonly created_at: string;
  readonly resolved_at: string | null;
}

export interface AuctionSessionRow {
  readonly session_id: string;
  readonly tenant_id: string;
  readonly floor_id: string | null;
  readonly session_code: string;
  readonly auction_mode: AuctionMode;
  readonly status: string;
  readonly leader_device_id: string;
  readonly fencing_token: number;
  readonly lease_expires_at: string;
}

export async function findFloorLotForTenant(
  db: DbPort,
  tenantId: string,
  lotId: string
): Promise<FloorLotRecord | null> {
  const res = await db.query<FloorLotRecord>(
    `SELECT lot_id, lot_code, status, total_boxes, available_boxes,
            net_grams::text AS net_grams, inspection_grade
     FROM auction.lots
     WHERE tenant_id = $1 AND lot_id = $2
     LIMIT 1`,
    [tenantId, lotId]
  );
  return res.rows[0] ?? null;
}

export async function lockFloorLotForBidInTx(
  tx: DbPort,
  tenantId: string,
  lotId: string
): Promise<FloorLotRecord | null> {
  const res = await tx.query<FloorLotRecord>(
    `SELECT lot_id, lot_code, status, total_boxes, available_boxes,
            net_grams::text AS net_grams, inspection_grade
     FROM auction.lots
     WHERE tenant_id = $1 AND lot_id = $2
     FOR UPDATE`,
    [tenantId, lotId]
  );
  return res.rows[0] ?? null;
}

export async function findFloorBuyerForTenant(
  db: DbPort,
  tenantId: string,
  buyerId: string
): Promise<FloorBuyerRecord | null> {
  const res = await db.query<FloorBuyerRecord>(
    `SELECT buyer_id, buyer_name, paddle_no,
            escrow_balance_paise::text AS escrow_balance_paise,
            approved_credit_paise::text AS approved_credit_paise,
            unsettled_payables_paise::text AS unsettled_payables_paise,
            active_holds_paise::text AS active_holds_paise
     FROM harbour.buyers
     WHERE tenant_id = $1 AND buyer_id = $2
     LIMIT 1`,
    [tenantId, buyerId]
  );
  return res.rows[0] ?? null;
}

export async function lockFloorBuyerForBidInTx(
  tx: DbPort,
  tenantId: string,
  buyerId: string
): Promise<FloorBuyerRecord | null> {
  const res = await tx.query<FloorBuyerRecord>(
    `SELECT buyer_id, buyer_name, paddle_no,
            escrow_balance_paise::text AS escrow_balance_paise,
            approved_credit_paise::text AS approved_credit_paise,
            unsettled_payables_paise::text AS unsettled_payables_paise,
            active_holds_paise::text AS active_holds_paise
     FROM harbour.buyers
     WHERE tenant_id = $1 AND buyer_id = $2
     FOR UPDATE`,
    [tenantId, buyerId]
  );
  return res.rows[0] ?? null;
}

export async function fetchPersistedLiveFloorState(
  db: DbPort,
  tenantId: string
): Promise<{ state: LiveFloorStateRow | null; bids: ReadonlyArray<LiveFloorBidRow> }> {
  const stateRes = await db.query<LiveFloorStateRow>(
    `SELECT tenant_id, active_lot_id, auction_mode,
            dutch_start_price_paise::text AS dutch_start_price_paise,
            dutch_step_paise::text AS dutch_step_paise,
            dutch_interval_sec, dutch_started_at, updated_at
     FROM auction.live_floor_state
     WHERE tenant_id = $1
     LIMIT 1`,
    [tenantId]
  );
  const state = stateRes.rows[0] ?? null;

  const bidsRes = state?.active_lot_id
    ? await db.query<LiveFloorBidRow>(
        `SELECT bid_id, tenant_id, lot_id, buyer_id, paddle_no, buyer_name,
                boxes_requested, price_per_kg_paise::text AS price_per_kg_paise,
                hold_paise::text AS hold_paise, status, submitted_by_user_id,
                submitted_by_name, created_at, resolved_at
         FROM auction.live_floor_bids
         WHERE tenant_id = $1 AND lot_id = $2 AND status = 'ACTIVE'
         ORDER BY price_per_kg_paise DESC, created_at DESC
         LIMIT 20`,
        [tenantId, state.active_lot_id]
      )
    : await db.query<LiveFloorBidRow>(
        `SELECT bid_id, tenant_id, lot_id, buyer_id, paddle_no, buyer_name,
                boxes_requested, price_per_kg_paise::text AS price_per_kg_paise,
                hold_paise::text AS hold_paise, status, submitted_by_user_id,
                submitted_by_name, created_at, resolved_at
         FROM auction.live_floor_bids
         WHERE tenant_id = $1 AND status = 'ACTIVE'
         ORDER BY price_per_kg_paise DESC, created_at DESC
         LIMIT 20`,
        [tenantId]
      );

  return { state, bids: bidsRes.rows };
}

export async function upsertPersistedLiveFloorStateInTx(
  tx: DbPort,
  row: LiveFloorStateRow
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
      row.tenant_id,
      row.active_lot_id,
      row.auction_mode,
      row.dutch_start_price_paise,
      row.dutch_step_paise,
      row.dutch_interval_sec,
      row.dutch_started_at,
      row.updated_at,
    ]
  );
}

export async function lockActiveBuyerBidsOnLotInTx(
  tx: DbPort,
  tenantId: string,
  lotId: string,
  buyerId: string
): Promise<ReadonlyArray<LiveFloorBidRow>> {
  const res = await tx.query<LiveFloorBidRow>(
    `SELECT bid_id, tenant_id, lot_id, buyer_id, paddle_no, buyer_name,
            boxes_requested, price_per_kg_paise::text AS price_per_kg_paise,
            hold_paise::text AS hold_paise, status, submitted_by_user_id,
            submitted_by_name, created_at, resolved_at
     FROM auction.live_floor_bids
     WHERE tenant_id = $1 AND lot_id = $2 AND buyer_id = $3 AND status = 'ACTIVE'
     FOR UPDATE`,
    [tenantId, lotId, buyerId]
  );
  return res.rows;
}

export async function lockFloorBidByIdInTx(
  tx: DbPort,
  tenantId: string,
  bidId: string
): Promise<LiveFloorBidRow | null> {
  const res = await tx.query<LiveFloorBidRow>(
    `SELECT bid_id, tenant_id, lot_id, buyer_id, paddle_no, buyer_name,
            boxes_requested, price_per_kg_paise::text AS price_per_kg_paise,
            hold_paise::text AS hold_paise, status, submitted_by_user_id,
            submitted_by_name, created_at, resolved_at
     FROM auction.live_floor_bids
     WHERE tenant_id = $1 AND bid_id = $2
     FOR UPDATE`,
    [tenantId, bidId]
  );
  return res.rows[0] ?? null;
}

export async function markFloorBidStatusInTx(
  tx: DbPort,
  tenantId: string,
  bidId: string,
  status: 'OUTBID' | 'WON' | 'RELEASED' | 'CANCELLED',
  resolvedAtIso: string
): Promise<void> {
  await tx.query(
    `UPDATE auction.live_floor_bids
     SET status = $1, resolved_at = $2
     WHERE tenant_id = $3 AND bid_id = $4`,
    [status, resolvedAtIso, tenantId, bidId]
  );
}

export async function adjustBuyerActiveHoldsInTx(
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

export async function insertLiveFloorBidInTx(
  tx: DbPort,
  row: Omit<LiveFloorBidRow, 'resolved_at'>
): Promise<void> {
  await tx.query(
    `INSERT INTO auction.live_floor_bids (
       bid_id, tenant_id, lot_id, buyer_id, paddle_no, buyer_name,
       boxes_requested, price_per_kg_paise, hold_paise, status,
       submitted_by_user_id, submitted_by_name, created_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
    [
      row.bid_id,
      row.tenant_id,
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

export async function releaseAllActiveTenantFloorHoldsInTx(
  tx: DbPort,
  tenantId: string,
  resolvedAtIso: string
): Promise<{ releasedBids: number; releasedHoldPaise: string }> {
  const activeRes = await tx.query<{ bid_id: string; buyer_id: string; hold_paise: string }>(
    `SELECT bid_id, buyer_id, hold_paise::text AS hold_paise
     FROM auction.live_floor_bids
     WHERE tenant_id = $1 AND status = 'ACTIVE'
     ORDER BY buyer_id ASC, bid_id ASC
     FOR UPDATE`,
    [tenantId]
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

  const sortedBuyerIds = [...byBuyer.keys()].sort();
  for (const buyerId of sortedBuyerIds) {
    const releaseAmt = byBuyer.get(buyerId) ?? 0n;
    if (releaseAmt > 0n) {
      await adjustBuyerActiveHoldsInTx(tx, tenantId, buyerId, -releaseAmt);
    }
  }

  await tx.query(
    `UPDATE auction.live_floor_bids
     SET status = 'RELEASED', resolved_at = $1
     WHERE tenant_id = $2 AND status = 'ACTIVE'`,
    [resolvedAtIso, tenantId]
  );

  return {
    releasedBids: activeRes.rows.length,
    releasedHoldPaise: totalReleased.toString(),
  };
}

export async function lockAuctionSessionForLeaseInTx(
  tx: DbPort,
  tenantId: string,
  sessionId: string
): Promise<AuctionSessionRow | null> {
  const res = await tx.query<AuctionSessionRow>(
    `SELECT session_id, tenant_id, floor_id, session_code, auction_mode, status,
            leader_device_id, fencing_token, lease_expires_at
     FROM auction.sessions
     WHERE tenant_id = $1 AND session_id = $2
     FOR UPDATE`,
    [tenantId, sessionId]
  );
  return res.rows[0] ?? null;
}

export async function updateAuctionSessionLeaseInTx(
  tx: DbPort,
  params: {
    tenantId: string;
    sessionId: string;
    leaderDeviceId: string;
    fencingToken: number;
    leaseExpiresAtIso: string;
  }
): Promise<AuctionSessionRow> {
  const res = await tx.query<AuctionSessionRow>(
    `UPDATE auction.sessions
     SET leader_device_id = $1,
         fencing_token = $2,
         lease_expires_at = $3
     WHERE tenant_id = $4 AND session_id = $5
     RETURNING session_id, tenant_id, floor_id, session_code, auction_mode, status,
               leader_device_id, fencing_token, lease_expires_at`,
    [
      params.leaderDeviceId,
      params.fencingToken,
      params.leaseExpiresAtIso,
      params.tenantId,
      params.sessionId,
    ]
  );
  return res.rows[0]!;
}

export async function closeAuctionSessionInTx(
  tx: DbPort,
  tenantId: string,
  sessionId: string,
  closedAtIso: string
): Promise<AuctionSessionRow> {
  const res = await tx.query<AuctionSessionRow>(
    `UPDATE auction.sessions
     SET status = 'CLOSED',
         lease_expires_at = $1
     WHERE tenant_id = $2 AND session_id = $3
     RETURNING session_id, tenant_id, floor_id, session_code, auction_mode, status,
               leader_device_id, fencing_token, lease_expires_at`,
    [closedAtIso, tenantId, sessionId]
  );
  return res.rows[0]!;
}

export async function fetchSessionClearingSummaryInTx(
  tx: DbPort,
  tenantId: string,
  sessionId: string
): Promise<{
  allocationCount: number;
  grossHammerPaise: string;
  fishermanNetPaise: string;
  totalGramsCleared: string;
}> {
  const res = await tx.query<{
    allocation_count: number;
    gross_hammer_paise: string;
    fisherman_net_paise: string;
    total_grams_cleared: string;
  }>(
    `SELECT COUNT(*)::int AS allocation_count,
            COALESCE(SUM(hammer_paise), 0)::text AS gross_hammer_paise,
            COALESCE(SUM(fisherman_net_paise), 0)::text AS fisherman_net_paise,
            COALESCE(SUM(grams_allocated), 0)::text AS total_grams_cleared
     FROM auction.sale_allocations
     WHERE tenant_id = $1 AND session_id = $2`,
    [tenantId, sessionId]
  );
  const row = res.rows[0];
  return {
    allocationCount: row?.allocation_count ?? 0,
    grossHammerPaise: row?.gross_hammer_paise ?? '0',
    fishermanNetPaise: row?.fisherman_net_paise ?? '0',
    totalGramsCleared: row?.total_grams_cleared ?? '0',
  };
}
