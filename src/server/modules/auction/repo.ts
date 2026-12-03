import type { DbPort } from '@server/ports/db.ts';

export async function fetchAllocationsKeysetPage(
  db: DbPort,
  params: {
    tenantId: string;
    limitPlusOne: number;
    cursor?: { ts: string; id: string } | null;
  }
) {
  if (params.cursor) {
    const res = await db.query<Record<string, unknown>>(
      `SELECT * FROM auction.sale_allocations
       WHERE tenant_id = $1
         AND (created_at, allocation_id) < ($2, $3)
       ORDER BY created_at DESC, allocation_id DESC
       LIMIT $4`,
      [params.tenantId, params.cursor.ts, params.cursor.id, params.limitPlusOne]
    );
    return res.rows;
  }
  const res = await db.query<Record<string, unknown>>(
    `SELECT * FROM auction.sale_allocations
     WHERE tenant_id = $1
     ORDER BY created_at DESC, allocation_id DESC
     LIMIT $2`,
    [params.tenantId, params.limitPlusOne]
  );
  return res.rows;
}

export interface FloorLotRecord {
  readonly lot_id: string;
  readonly lot_code: string;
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

export async function findFloorLotForTenant(
  db: DbPort,
  tenantId: string,
  lotId: string
): Promise<FloorLotRecord | null> {
  const res = await db.query<FloorLotRecord>(
    `SELECT lot_id, lot_code, total_boxes, available_boxes, net_grams::text AS net_grams, inspection_grade
     FROM auction.lots
     WHERE tenant_id = $1 AND lot_id = $2
     LIMIT 1`,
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

