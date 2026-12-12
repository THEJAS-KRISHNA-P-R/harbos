import type { AuctionMode } from '@shared/ids.ts';

export type UnsoldLotPolicy = 'CARRY_OVER' | 'RETURN_TO_FISHER';

export interface AuctionFloorRow {
  readonly floor_id: string;
  readonly tenant_id: string;
  readonly floor_code: string;
  readonly name_en: string;
  readonly name_ml: string;
  readonly active_lot_id: string | null;
  readonly auction_mode: AuctionMode;
  readonly min_bid_increment_paise: string;
  readonly dutch_start_price_paise: string | null;
  readonly dutch_floor_price_paise: string | null;
  readonly dutch_step_paise: string | null;
  readonly dutch_interval_sec: number;
  readonly dutch_started_at: string | null;
  readonly dutch_stopped_at: string | null;
  readonly dutch_winner_bid_id: string | null;
  readonly is_active: boolean;
  readonly created_at: string;
  readonly updated_at: string;
}

export interface FloorBidRecord {
  readonly bid_id: string;
  readonly tenant_id: string;
  readonly floor_id?: string | null | undefined;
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

export interface FloorLotRuleRow {
  readonly lot_id: string;
  readonly lot_code: string;
  readonly species_id: string;
  readonly status: string;
  readonly total_boxes: number;
  readonly available_boxes: number;
  readonly net_grams: string;
  readonly inspection_grade: string | null;
  readonly floor_id: string | null;
}

export interface FloorBuyerRow {
  readonly buyer_id: string;
  readonly buyer_name: string;
  readonly paddle_no: number;
  readonly escrow_balance_paise: string;
  readonly approved_credit_paise: string;
  readonly unsettled_payables_paise: string;
  readonly active_holds_paise: string;
}

export interface OpenFloorSessionRow {
  readonly session_id: string;
  readonly session_code: string;
  readonly floor_id: string | null;
  readonly auction_mode: AuctionMode;
  readonly status: string;
  readonly fencing_token: number;
}

export interface UnsoldLotSummaryItem {
  readonly lotId: string;
  readonly lotCode: string;
  readonly availableBoxes: number;
  readonly totalBoxes: number;
  readonly unsoldGrams: string;
  readonly previousStatus: string;
  readonly resolution: UnsoldLotPolicy;
}
