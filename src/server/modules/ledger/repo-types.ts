import type { CommercialMode, FloorEnforcement } from '@shared/ids.ts';

export interface InsertJournalRowParams {
  journalId: string;
  tenantId: string;
  referenceType: string;
  referenceId: string;
  description: string;
  reversesJournalId: string | null;
  authorizedByUser1: string | null;
  authorizedByUser2: string | null;
  reasonNote: string | null;
  totalAmountPaise: string;
  createdAtIso: string;
}

export interface InsertEntryAndUpdateAccountParams {
  entrySeq: string;
  tenantId: string;
  journalId: string;
  accountId: string;
  direction: 'D' | 'C';
  amountPaise: string;
  prevRowHash: string;
  rowHash: string;
  createdAtIso: string;
  newBalancePaise: string | null;
}

export interface LedgerEntryRow {
  entry_seq: string;
  journal_id: string;
  account_id: string;
  direction: 'D' | 'C';
  amount_paise: string;
  prev_row_hash: string;
  row_hash: string;
  created_at_utc_iso_ms: string;
}

export interface ExistingAllocationRow {
  allocation_id: string;
  journal_id: string;
  hammer_paise: string;
  buyer_payable_paise: string;
  fisherman_net_paise: string;
  bonus_escrow_paise: string;
  floor_warning_triggered: boolean;
  server_latency_ms: number;
  request_hash: string | null;
}

export interface WinningFloorBidRow {
  bid_id: string;
  buyer_id: string;
  price_per_kg_paise: string;
  boxes_requested: number;
}

export interface TenantLedgerConfigRow {
  floor_enforcement: FloorEnforcement;
  active_policy_id: string;
  hms_account_id: string;
  coop_pool_account_id: string;
  harbouros_revenue_account_id: string;
  gst_payable_account_id: string;
  timezone: string;
}

export interface CommissionPolicyRow {
  policy_id: string;
  commercial_mode: CommercialMode;
  commission_bps: number;
  auctioneer_share_bps: number;
  hms_share_bps: number;
  fisher_bonus_share_bps: number;
  coop_share_bps: number;
  institutional_tech_share_bps: number;
  buyer_fee_bps: number;
  gst_rate_bps: number;
  legal_signoff_ref: string | null;
  legal_signoff_date: string | null;
}

export interface LockedLotRow {
  lot_id: string;
  lot_code: string;
  vessel_id: string;
  fisherman_id: string;
  species_id: string;
  total_boxes: number;
  available_boxes: number;
  net_grams: string;
  available_grams: string;
  inspection_grade: string | null;
  status: string;
}

export interface LockedBuyerRow {
  buyer_id: string;
  buyer_name: string;
  escrow_balance_paise: string;
  approved_credit_paise: string;
  unsettled_payables_paise: string;
  active_holds_paise: string;
  receivable_account_id: string;
}

export interface FinalizeAllocationParams {
  tenantId: string;
  buyerId: string;
  buyerPayableDeltaPaise: string;
  lotId: string;
  remainingBoxes: number;
  remainingGrams: string;
  newLotStatus: string;
  allocationRowParams: ReadonlyArray<unknown>;
  outboxEventId: string;
  fishermanId: string;
  outboxPayloadJson: string;
  nowIso: string;
}

export interface ReversalRequestRow {
  reversal_id: string;
  original_journal_id: string;
  reason_note: string;
  requested_by_user_id: string;
  status: string;
}
