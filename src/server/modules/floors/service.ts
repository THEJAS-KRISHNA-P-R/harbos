import crypto from 'node:crypto';
import { auditInTx, type DbPort } from '@server/ports/db.ts';
import { AppError } from '@server/platform/errors.ts';
import type { AuthSessionClaims } from '@server/platform/auth.ts';
import { ACT_16_2021_CITATIONS } from '@shared/contracts/statute.ts';
import { computeDutchClockPrice } from '@shared/domain/dutch-clock.ts';
import type { AuctionMode, FloorEnforcement } from '@shared/ids.ts';
import {
  adjustFloorBuyerHoldsInTx,
  ensurePrimaryAuctionFloorInTx,
  fetchActiveBidsForFloor,
  fetchAuctionFloorById,
  fetchHighestActiveBidOnFloorLotInTx,
  fetchLotSpeciesId,
  fetchSpeciesAndTenantFloorRules,
  findOpenSessionForFloorInTx,
  insertAuctionFloorInTx,
  insertLiveFloorBidOnFloorInTx,
  listAuctionFloorsForTenant,
  lockAuctionFloorInTx,
  lockFloorBuyerInTx,
  lockFloorLotWithRulesInTx,
  lockPriorActiveBuyerBidsOnLotInTx,
  markFloorBidOutbidInTx,
  primaryFloorIdForTenant,
  syncLegacyLiveFloorStateInTx,
  updateAuctionFloorStateInTx,
  type AuctionFloorRow,
  type FloorBidRecord,
} from './repo.ts';

export interface FloorLiveBidView {
  readonly bidId: string;
  readonly lotId: string;
  readonly buyerId: string;
  readonly paddleNo: number;
  readonly buyerName: string;
  readonly boxesRequested: number;
  readonly pricePerKgPaise: string;
  readonly holdPaise: string;
  readonly status: FloorBidRecord['status'];
  readonly submittedByName: string;
  readonly createdAtIso: string;
}

export interface MultiFloorLiveState {
  readonly tenantId: string;
  readonly floorId: string;
  readonly floorCode: string;
  readonly floorNameEn: string;
  readonly floorNameMl: string;
  readonly activeLotId: string | null;
  readonly auctionMode: AuctionMode;
  readonly minBidIncrementPaise: string;
  readonly dutchStartPricePaise: string | null;
  readonly dutchFloorPricePaise: string | null;
  readonly dutchStepPaise: string | null;
  readonly dutchIntervalSec: number;
  readonly dutchStartedAtIso: string | null;
  readonly dutchStoppedAtIso: string | null;
  readonly dutchWinnerBidId: string | null;
  readonly currentDutchPricePaise: string | null;
  readonly dutchReachedFloor: boolean;
  readonly openSessionId: string | null;
  readonly serverTimeIso: string;
  readonly bids: ReadonlyArray<FloorLiveBidView>;
  readonly updatedAtIso: string;
}

const CLEARED_AUCTION_STATUSES = new Set(['OPEN_FOR_AUCTION', 'PARTIALLY_SOLD']);

export function toFloorLiveBidView(row: FloorBidRecord): FloorLiveBidView {
  return {
    bidId: row.bid_id,
    lotId: row.lot_id,
    buyerId: row.buyer_id,
    paddleNo: row.paddle_no,
    buyerName: row.buyer_name,
    boxesRequested: row.boxes_requested,
    pricePerKgPaise: row.price_per_kg_paise,
    holdPaise: row.hold_paise,
    status: row.status,
    submittedByName: row.submitted_by_name,
    createdAtIso: row.created_at,
  };
}

export function assertLotClearedForAuction(lot: {
  lot_code: string;
  status: string;
  inspection_grade: string | null;
}): void {
  if (lot.inspection_grade === 'REJECTED_UNFIT' || lot.status === 'BLOCKED_UNFIT') {
    throw new AppError(
      'LOT_REJECTED_UNFIT_S21',
      `Lot ${lot.lot_code} failed s.21 quality inspection and cannot be auctioned`,
      409
    );
  }
  if (!lot.inspection_grade || !CLEARED_AUCTION_STATUSES.has(lot.status)) {
    throw new AppError(
      'LOT_NOT_CLEARED_FOR_AUCTION',
      `Lot ${lot.lot_code} has status ${lot.status} and must be quality-inspected and OPEN_FOR_AUCTION before bidding`,
      409
    );
  }
}

export async function hydrateFloorState(
  db: DbPort,
  floor: AuctionFloorRow,
  nowMs = Date.now()
): Promise<MultiFloorLiveState> {
  const [bids, openSession] = await Promise.all([
    fetchActiveBidsForFloor(db, floor.tenant_id, floor.floor_id, floor.active_lot_id),
    findOpenSessionForFloorInTx(db, floor.tenant_id, floor.floor_id),
  ]);

  let floorEnforcement: FloorEnforcement = 'WARN';
  let speciesFloorPaisePerKg: bigint | null = null;
  if (floor.active_lot_id) {
    const speciesId = await fetchLotSpeciesId(db, floor.tenant_id, floor.active_lot_id);
    if (speciesId) {
      const rules = await fetchSpeciesAndTenantFloorRules(db, floor.tenant_id, speciesId);
      floorEnforcement = rules.floorEnforcement;
      speciesFloorPaisePerKg = rules.speciesFloorPaisePerKg;
    }
  }

  let currentDutchPricePaise: string | null = null;
  let dutchReachedFloor = false;
  if (
    floor.auction_mode === 'DUTCH_CLOCK' &&
    floor.dutch_started_at &&
    floor.dutch_start_price_paise
  ) {
    const evalMs = floor.dutch_stopped_at ? Date.parse(floor.dutch_stopped_at) : nowMs;
    const calc = computeDutchClockPrice({
      startPricePaise: BigInt(floor.dutch_start_price_paise),
      stepPaise: BigInt(floor.dutch_step_paise ?? '1000'),
      intervalSec: floor.dutch_interval_sec,
      startedAtIso: floor.dutch_started_at,
      nowMs: Number.isNaN(evalMs) ? nowMs : evalMs,
      speciesFloorPricePaise: speciesFloorPaisePerKg,
      explicitDutchFloorPaise: floor.dutch_floor_price_paise
        ? BigInt(floor.dutch_floor_price_paise)
        : null,
      floorEnforcement,
    });
    currentDutchPricePaise = calc.currentPricePaise.toString();
    dutchReachedFloor = calc.reachedFloor;
  }

  return {
    tenantId: floor.tenant_id,
    floorId: floor.floor_id,
    floorCode: floor.floor_code,
    floorNameEn: floor.name_en,
    floorNameMl: floor.name_ml,
    activeLotId: floor.active_lot_id,
    auctionMode: floor.auction_mode,
    minBidIncrementPaise: floor.min_bid_increment_paise,
    dutchStartPricePaise: floor.dutch_start_price_paise,
    dutchFloorPricePaise: floor.dutch_floor_price_paise,
    dutchStepPaise: floor.dutch_step_paise,
    dutchIntervalSec: floor.dutch_interval_sec,
    dutchStartedAtIso: floor.dutch_started_at,
    dutchStoppedAtIso: floor.dutch_stopped_at,
    dutchWinnerBidId: floor.dutch_winner_bid_id,
    currentDutchPricePaise,
    dutchReachedFloor,
    openSessionId: openSession?.session_id ?? null,
    serverTimeIso: new Date(nowMs).toISOString(),
    bids: bids.map(toFloorLiveBidView),
    updatedAtIso: floor.updated_at,
  };
}

export async function listTenantAuctionFloors(
  db: DbPort,
  tenantId: string
): Promise<ReadonlyArray<MultiFloorLiveState>> {
  let floors = await listAuctionFloorsForTenant(db, tenantId);
  if (floors.length === 0) {
    const nowIso = new Date().toISOString();
    const created = await db.transaction((tx) => ensurePrimaryAuctionFloorInTx(tx, tenantId, nowIso));
    floors = [created];
  }
  const nowMs = Date.now();
  return Promise.all(floors.map((f) => hydrateFloorState(db, f, nowMs)));
}

export async function createTenantAuctionFloor(
  db: DbPort,
  claims: AuthSessionClaims,
  input: {
    floorCode: string;
    nameEn: string;
    nameMl?: string | undefined;
    auctionMode?: AuctionMode | undefined;
    minBidIncrementPaise?: string | number | undefined;
  }
): Promise<MultiFloorLiveState> {
  const tenantId = claims.tenantId;
  const nowIso = new Date().toISOString();
  const cleanCode = input.floorCode.trim().toUpperCase();
  const floorId = `FLR-${tenantId}-${cleanCode.replace(/[^A-Z0-9]+/g, '-')}-${crypto.randomUUID().slice(0, 4).toUpperCase()}`;
  const minInc = BigInt(input.minBidIncrementPaise ?? 1000);
  if (minInc <= 0n) {
    throw new AppError('VALIDATION_ERROR', 'minBidIncrementPaise must be > 0', 400);
  }

  return db.transaction(async (tx) => {
    const floor = await insertAuctionFloorInTx(tx, {
      floorId,
      tenantId,
      floorCode: cleanCode,
      nameEn: input.nameEn.trim(),
      nameMl: input.nameMl?.trim() || input.nameEn.trim(),
      auctionMode: input.auctionMode ?? 'PHYSICAL_SHOUT',
      minBidIncrementPaise: minInc.toString(),
      nowIso,
    });
    await auditInTx(tx, {
      tenantId,
      actorUserId: claims.sub,
      actorRole: claims.role,
      actionCode: 'AUCTION_FLOOR_CREATED',
      targetType: 'AUCTION_FLOOR',
      targetId: floor.floor_id,
      details: {
        floorCode: floor.floor_code,
        nameEn: floor.name_en,
        auctionMode: floor.auction_mode,
        minBidIncrementPaise: floor.min_bid_increment_paise,
      },
    });
    return hydrateFloorState(tx, floor);
  });
}

export async function getPersistedAuctionFloorState(
  db: DbPort,
  tenantId: string,
  floorId?: string | undefined
): Promise<MultiFloorLiveState> {
  let floor = await fetchAuctionFloorById(db, tenantId, floorId);
  if (!floor) {
    if (floorId) {
      throw new AppError('NOT_FOUND', `Auction floor ${floorId} not found`, 404);
    }
    const nowIso = new Date().toISOString();
    floor = await db.transaction((tx) => ensurePrimaryAuctionFloorInTx(tx, tenantId, nowIso));
  }
  return hydrateFloorState(db, floor);
}

export async function setPersistedActiveFloorLot(
  db: DbPort,
  claims: AuthSessionClaims,
  input: {
    floorId?: string | undefined;
    lotId: string | null;
    auctionMode: AuctionMode;
    minBidIncrementPaise?: string | number | undefined;
    dutchStartPricePaise?: string | null | undefined;
    dutchFloorPricePaise?: string | null | undefined;
    dutchStepPaise?: string | null | undefined;
    dutchIntervalSec?: number | undefined;
  }
): Promise<{ state: MultiFloorLiveState; lotCode: string }> {
  const tenantId = claims.tenantId;
  const nowIso = new Date().toISOString();

  return db.transaction(async (tx) => {
    const floor = await lockAuctionFloorInTx(tx, tenantId, input.floorId, nowIso);
    if (!floor) {
      throw new AppError('NOT_FOUND', `Auction floor ${input.floorId ?? 'primary'} not found`, 404);
    }

    let lotCode = 'Standby';
    let speciesFloorStr: string | null = null;
    if (input.lotId) {
      const lot = await lockFloorLotWithRulesInTx(tx, tenantId, input.lotId);
      if (!lot) {
        throw new AppError('NOT_FOUND', `Lot ${input.lotId} not found for this harbour`, 404);
      }
      if (lot.inspection_grade === 'REJECTED_UNFIT' || lot.status === 'BLOCKED_UNFIT') {
        throw new AppError('LOT_REJECTED_UNFIT_S21', 'Rejected unfit lots cannot be placed on the auction block', 409);
      }
      if (lot.status === 'VOIDED' || lot.status === 'WITHDRAWN' || lot.status === 'UNSOLD') {
        throw new AppError(
          'LOT_NOT_CLEARED_FOR_AUCTION',
          `Lot ${lot.lot_code} is ${lot.status} and cannot be placed on the auction block`,
          409
        );
      }
      lotCode = lot.lot_code;
      const rules = await fetchSpeciesAndTenantFloorRules(tx, tenantId, lot.species_id);
      speciesFloorStr = rules.speciesFloorPaisePerKg > 0n ? rules.speciesFloorPaisePerKg.toString() : null;
    }

    const updated = await updateAuctionFloorStateInTx(tx, {
      tenantId,
      floorId: floor.floor_id,
      activeLotId: input.lotId,
      auctionMode: input.auctionMode,
      minBidIncrementPaise:
        input.minBidIncrementPaise !== undefined ? BigInt(input.minBidIncrementPaise).toString() : undefined,
      dutchStartPricePaise: input.auctionMode === 'DUTCH_CLOCK' ? (input.dutchStartPricePaise ?? null) : null,
      dutchFloorPricePaise:
        input.auctionMode === 'DUTCH_CLOCK' ? (input.dutchFloorPricePaise ?? speciesFloorStr) : null,
      dutchStepPaise: input.auctionMode === 'DUTCH_CLOCK' ? (input.dutchStepPaise ?? '1000') : null,
      dutchIntervalSec: Math.max(1, Math.min(60, input.dutchIntervalSec ?? 3)),
      dutchStartedAt: input.auctionMode === 'DUTCH_CLOCK' ? nowIso : null,
      dutchStoppedAt: null,
      dutchWinnerBidId: null,
      updatedAt: nowIso,
    });

    if (floor.floor_id === primaryFloorIdForTenant(tenantId)) {
      await syncLegacyLiveFloorStateInTx(tx, updated);
    }

    const state = await hydrateFloorState(tx, updated);
    return { state, lotCode };
  });
}

export async function placePersistedFloorBidWithEscrowHold(
  db: DbPort,
  claims: AuthSessionClaims,
  input: {
    floorId?: string | undefined;
    lotId: string;
    buyerId: string;
    boxesRequested: number;
    pricePerKgPaise: number | string;
  }
): Promise<{
  bid: FloorLiveBidView;
  floor: MultiFloorLiveState;
  lotCode: string;
  buyerActiveHoldsPaise: string;
  floorWarningTriggered: boolean;
}> {
  const tenantId = claims.tenantId;
  if (claims.role === 'WHOLESALE_BUYER' && claims.entityRefId && claims.entityRefId !== input.buyerId) {
    throw new AppError('FORBIDDEN', 'Buyers may only place live bids using their own registered paddle', 403);
  }

  const pricePerKgPaise = BigInt(String(input.pricePerKgPaise));
  if (pricePerKgPaise <= 0n) {
    throw new AppError('VALIDATION_ERROR', 'Bid pricePerKgPaise must be strictly positive', 400);
  }
  const nowIso = new Date().toISOString();

  return db.transaction(async (tx) => {
    const floor = await lockAuctionFloorInTx(tx, tenantId, input.floorId, nowIso);
    if (!floor) {
      throw new AppError('NOT_FOUND', `Auction floor ${input.floorId ?? 'primary'} not found`, 404);
    }
    if (floor.auction_mode === 'DUTCH_CLOCK') {
      throw new AppError(
        'CONFLICT',
        `Floor ${floor.floor_code} is running a server Dutch clock; submit POST /api/v1/auction/floor/dutch/stop instead`,
        409
      );
    }

    const openSession = await findOpenSessionForFloorInTx(tx, tenantId, floor.floor_id);
    if (!openSession) {
      throw new AppError(
        'SESSION_NOT_OPEN',
        `No OPEN auction session exists on floor ${floor.floor_code}; bids are rejected until a session is opened`,
        409
      );
    }

    const lot = await lockFloorLotWithRulesInTx(tx, tenantId, input.lotId);
    if (!lot) {
      throw new AppError('NOT_FOUND', `Lot ${input.lotId} not found`, 404);
    }
    if (!floor.active_lot_id || floor.active_lot_id !== lot.lot_id) {
      throw new AppError(
        'LOT_NOT_ACTIVE_ON_FLOOR',
        `Lot ${lot.lot_code} is not the active lot on floor ${floor.floor_code}`,
        409
      );
    }
    assertLotClearedForAuction(lot);

    if (lot.status === 'FULLY_SOLD' || lot.available_boxes < input.boxesRequested) {
      throw new AppError('CONFLICT', `Only ${lot.available_boxes} boxes remain on lot ${lot.lot_code}`, 409);
    }

    const rules = await fetchSpeciesAndTenantFloorRules(tx, tenantId, lot.species_id);
    let floorWarningTriggered = false;
    if (rules.speciesFloorPaisePerKg > 0n && pricePerKgPaise < rules.speciesFloorPaisePerKg) {
      if (rules.floorEnforcement === 'BLOCK') {
        throw new AppError(
          'BASIC_PRICE_BREACH',
          `Bid price (${pricePerKgPaise.toString()} paise/kg) is below notified s.19 floor price (${rules.speciesFloorPaisePerKg.toString()} paise/kg) (${ACT_16_2021_CITATIONS.BASIC_FLOOR_PRICE})`,
          422
        );
      }
      floorWarningTriggered = true;
    }

    const highestActiveBid = await fetchHighestActiveBidOnFloorLotInTx(tx, tenantId, floor.floor_id, lot.lot_id);
    const minIncrement = BigInt(floor.min_bid_increment_paise);
    if (highestActiveBid !== null && pricePerKgPaise < highestActiveBid + minIncrement) {
      throw new AppError(
        'BID_INCREMENT_TOO_LOW',
        `Bid must beat current high bid (${highestActiveBid.toString()} paise/kg) by at least ${minIncrement.toString()} paise/kg`,
        422
      );
    }

    const buyer = await lockFloorBuyerInTx(tx, tenantId, input.buyerId);
    if (!buyer) {
      throw new AppError('NOT_FOUND', `Buyer ${input.buyerId} not found`, 404);
    }

    const priorBuyerBids = await lockPriorActiveBuyerBidsOnLotInTx(tx, tenantId, lot.lot_id, buyer.buyer_id);
    let priorHoldToRelease = 0n;
    for (const prevBid of priorBuyerBids) {
      priorHoldToRelease += BigInt(prevBid.hold_paise);
      await markFloorBidOutbidInTx(tx, tenantId, prevBid.bid_id, nowIso);
    }

    const gramsEst = (BigInt(lot.net_grams) * BigInt(input.boxesRequested)) / BigInt(Math.max(1, lot.total_boxes));
    const requiredHoldPaise = (gramsEst * pricePerKgPaise) / 1000n;
    const currentHoldsAfterRelease =
      BigInt(buyer.active_holds_paise) > priorHoldToRelease
        ? BigInt(buyer.active_holds_paise) - priorHoldToRelease
        : 0n;
    const availableCreditPaise =
      BigInt(buyer.escrow_balance_paise) +
      BigInt(buyer.approved_credit_paise) -
      BigInt(buyer.unsettled_payables_paise) -
      currentHoldsAfterRelease;

    if (requiredHoldPaise > availableCreditPaise) {
      throw new AppError(
        'CONFLICT',
        `Bid hold (${requiredHoldPaise.toString()} paise) exceeds available trading limit (${availableCreditPaise.toString()} paise) for #${buyer.paddle_no} ${buyer.buyer_name}`,
        409
      );
    }

    const netHoldDelta = requiredHoldPaise - priorHoldToRelease;
    const buyerActiveHoldsPaise =
      netHoldDelta !== 0n
        ? await adjustFloorBuyerHoldsInTx(tx, tenantId, buyer.buyer_id, netHoldDelta)
        : buyer.active_holds_paise;

    const bidRow = {
      bid_id: `BID-${crypto.randomUUID().slice(0, 12).toUpperCase()}`,
      tenant_id: tenantId,
      floor_id: floor.floor_id,
      lot_id: lot.lot_id,
      buyer_id: buyer.buyer_id,
      paddle_no: buyer.paddle_no,
      buyer_name: buyer.buyer_name,
      boxes_requested: input.boxesRequested,
      price_per_kg_paise: pricePerKgPaise.toString(),
      hold_paise: requiredHoldPaise.toString(),
      status: 'ACTIVE' as const,
      submitted_by_user_id: claims.sub,
      submitted_by_name: claims.fullName,
      created_at: nowIso,
    };
    await insertLiveFloorBidOnFloorInTx(tx, bidRow);

    await auditInTx(tx, {
      tenantId,
      actorUserId: claims.sub,
      actorRole: claims.role,
      actionCode: 'FLOOR_BID_ESCROW_HOLD_PLACED',
      targetType: 'LIVE_FLOOR_BID',
      targetId: bidRow.bid_id,
      details: {
        floorId: floor.floor_id,
        floorCode: floor.floor_code,
        sessionId: openSession.session_id,
        lotId: lot.lot_id,
        buyerId: buyer.buyer_id,
        boxesRequested: input.boxesRequested,
        pricePerKgPaise: pricePerKgPaise.toString(),
        holdPaise: requiredHoldPaise.toString(),
        buyerActiveHoldsPaise,
        floorWarningTriggered,
      },
    });

    const refreshedFloor = await hydrateFloorState(tx, floor);
    return {
      bid: toFloorLiveBidView({ ...bidRow, resolved_at: null }),
      floor: refreshedFloor,
      lotCode: lot.lot_code,
      buyerActiveHoldsPaise,
      floorWarningTriggered,
    };
  });
}
