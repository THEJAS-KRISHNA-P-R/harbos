import crypto from 'node:crypto';
import { auditInTx, type DbPort } from '@server/ports/db.ts';
import { AppError } from '@server/platform/errors.ts';
import type { AuthSessionClaims } from '@server/platform/auth.ts';
import { computeDutchClockPrice } from '@shared/domain/dutch-clock.ts';
import {
  adjustFloorBuyerHoldsInTx,
  fetchSpeciesAndTenantFloorRules,
  findOpenSessionForFloorInTx,
  insertLiveFloorBidOnFloorInTx,
  lockAuctionFloorInTx,
  lockFloorBuyerInTx,
  lockFloorLotWithRulesInTx,
  primaryFloorIdForTenant,
  syncLegacyLiveFloorStateInTx,
  updateAuctionFloorStateInTx,
} from './repo.ts';
import {
  assertLotClearedForAuction,
  hydrateFloorState,
  toFloorLiveBidView,
  type FloorLiveBidView,
  type MultiFloorLiveState,
} from './service.ts';

export async function startServerDutchClock(
  db: DbPort,
  claims: AuthSessionClaims,
  input: {
    floorId?: string | undefined;
    lotId: string;
    startPricePaise: string | number;
    stepPaise?: string | number | undefined;
    intervalSec?: number | undefined;
    floorPricePaise?: string | number | null | undefined;
  }
): Promise<{ floor: MultiFloorLiveState; lotCode: string }> {
  const tenantId = claims.tenantId;
  const startPrice = BigInt(String(input.startPricePaise));
  const stepPaise = BigInt(String(input.stepPaise ?? 1000));
  const intervalSec = Math.max(1, Math.min(60, input.intervalSec ?? 3));
  if (startPrice <= 0n || stepPaise <= 0n) {
    throw new AppError('VALIDATION_ERROR', 'Dutch clock startPricePaise and stepPaise must be > 0', 400);
  }

  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();

  return db.transaction(async (tx) => {
    const floor = await lockAuctionFloorInTx(tx, tenantId, input.floorId, nowIso);
    if (!floor) {
      throw new AppError('NOT_FOUND', `Auction floor ${input.floorId ?? 'primary'} not found`, 404);
    }
    const openSession = await findOpenSessionForFloorInTx(tx, tenantId, floor.floor_id);
    if (!openSession) {
      throw new AppError(
        'SESSION_NOT_OPEN',
        `No OPEN auction session exists on floor ${floor.floor_code}; open a session before starting the Dutch clock`,
        409
      );
    }

    const lot = await lockFloorLotWithRulesInTx(tx, tenantId, input.lotId);
    if (!lot) {
      throw new AppError('NOT_FOUND', `Lot ${input.lotId} not found`, 404);
    }
    assertLotClearedForAuction(lot);

    const rules = await fetchSpeciesAndTenantFloorRules(tx, tenantId, lot.species_id);
    if (rules.floorEnforcement === 'BLOCK' && rules.speciesFloorPaisePerKg > startPrice) {
      throw new AppError(
        'BASIC_PRICE_BREACH',
        `Dutch clock start price (${startPrice.toString()} paise/kg) cannot be below s.19 floor price (${rules.speciesFloorPaisePerKg.toString()} paise/kg)`,
        422
      );
    }

    const explicitFloor =
      input.floorPricePaise !== undefined && input.floorPricePaise !== null
        ? BigInt(String(input.floorPricePaise))
        : null;
    const effectiveFloor =
      rules.floorEnforcement === 'BLOCK' && rules.speciesFloorPaisePerKg > (explicitFloor ?? 0n)
        ? rules.speciesFloorPaisePerKg
        : explicitFloor ?? (rules.speciesFloorPaisePerKg > 0n ? rules.speciesFloorPaisePerKg : null);

    const updated = await updateAuctionFloorStateInTx(tx, {
      tenantId,
      floorId: floor.floor_id,
      activeLotId: lot.lot_id,
      auctionMode: 'DUTCH_CLOCK',
      dutchStartPricePaise: startPrice.toString(),
      dutchFloorPricePaise: effectiveFloor ? effectiveFloor.toString() : null,
      dutchStepPaise: stepPaise.toString(),
      dutchIntervalSec: intervalSec,
      dutchStartedAt: nowIso,
      dutchStoppedAt: null,
      dutchWinnerBidId: null,
      updatedAt: nowIso,
    });

    if (floor.floor_id === primaryFloorIdForTenant(tenantId)) {
      await syncLegacyLiveFloorStateInTx(tx, updated);
    }

    await auditInTx(tx, {
      tenantId,
      actorUserId: claims.sub,
      actorRole: claims.role,
      actionCode: 'DUTCH_CLOCK_STARTED',
      targetType: 'AUCTION_FLOOR',
      targetId: floor.floor_id,
      details: {
        floorCode: floor.floor_code,
        sessionId: openSession.session_id,
        lotId: lot.lot_id,
        startPricePaise: startPrice.toString(),
        floorPricePaise: effectiveFloor?.toString() ?? null,
        stepPaise: stepPaise.toString(),
        intervalSec,
        startedAtIso: nowIso,
      },
    });

    const state = await hydrateFloorState(tx, updated, nowMs);
    return { floor: state, lotCode: lot.lot_code };
  });
}

export async function stopServerDutchClockAtomically(
  db: DbPort,
  claims: AuthSessionClaims,
  input: {
    floorId?: string | undefined;
    lotId?: string | undefined;
    buyerId: string;
    boxesRequested: number;
  }
): Promise<{
  winningBid: FloorLiveBidView;
  serverComputedPricePaise: string;
  elapsedTicks: number;
  reachedFloor: boolean;
  floorWarningTriggered: boolean;
  buyerActiveHoldsPaise: string;
  floor: MultiFloorLiveState;
  lotCode: string;
  serverTimeIso: string;
}> {
  const tenantId = claims.tenantId;
  if (claims.role === 'WHOLESALE_BUYER' && claims.entityRefId && claims.entityRefId !== input.buyerId) {
    throw new AppError('FORBIDDEN', 'Buyers may only stop the Dutch clock using their own registered paddle', 403);
  }

  return db.transaction(async (tx) => {
    const receiptNowMs = Date.now();
    const receiptNowIso = new Date(receiptNowMs).toISOString();

    const floor = await lockAuctionFloorInTx(tx, tenantId, input.floorId, receiptNowIso);
    if (!floor) {
      throw new AppError('NOT_FOUND', `Auction floor ${input.floorId ?? 'primary'} not found`, 404);
    }

    if (
      floor.auction_mode !== 'DUTCH_CLOCK' ||
      !floor.dutch_started_at ||
      !floor.dutch_start_price_paise ||
      !floor.active_lot_id
    ) {
      throw new AppError('DUTCH_CLOCK_NOT_RUNNING', `No active Dutch clock is running on floor ${floor.floor_code}`, 409);
    }
    if (floor.dutch_stopped_at || floor.dutch_winner_bid_id) {
      throw new AppError(
        'DUTCH_ALREADY_STOPPED',
        `Dutch clock on floor ${floor.floor_code} was already stopped at ${floor.dutch_stopped_at ?? 'prior tick'}`,
        409
      );
    }
    if (input.lotId && input.lotId !== floor.active_lot_id) {
      throw new AppError(
        'LOT_NOT_ACTIVE_ON_FLOOR',
        `Lot ${input.lotId} is not the active Dutch clock lot on floor ${floor.floor_code}`,
        409
      );
    }

    const openSession = await findOpenSessionForFloorInTx(tx, tenantId, floor.floor_id);
    if (!openSession) {
      throw new AppError('SESSION_NOT_OPEN', `No OPEN auction session exists on floor ${floor.floor_code}`, 409);
    }

    const lot = await lockFloorLotWithRulesInTx(tx, tenantId, floor.active_lot_id);
    if (!lot) {
      throw new AppError('NOT_FOUND', `Active lot ${floor.active_lot_id} not found`, 404);
    }
    assertLotClearedForAuction(lot);

    if (lot.status === 'FULLY_SOLD' || lot.available_boxes < input.boxesRequested) {
      throw new AppError('CONFLICT', `Only ${lot.available_boxes} boxes remain on lot ${lot.lot_code}`, 409);
    }

    const rules = await fetchSpeciesAndTenantFloorRules(tx, tenantId, lot.species_id);
    const computed = computeDutchClockPrice({
      startPricePaise: BigInt(floor.dutch_start_price_paise),
      stepPaise: BigInt(floor.dutch_step_paise ?? '1000'),
      intervalSec: floor.dutch_interval_sec,
      startedAtIso: floor.dutch_started_at,
      nowMs: receiptNowMs,
      speciesFloorPricePaise: rules.speciesFloorPaisePerKg,
      explicitDutchFloorPaise: floor.dutch_floor_price_paise ? BigInt(floor.dutch_floor_price_paise) : null,
      floorEnforcement: rules.floorEnforcement,
    });

    const serverPrice = computed.currentPricePaise;
    const floorWarningTriggered =
      rules.floorEnforcement === 'WARN' &&
      rules.speciesFloorPaisePerKg > 0n &&
      serverPrice < rules.speciesFloorPaisePerKg;

    const buyer = await lockFloorBuyerInTx(tx, tenantId, input.buyerId);
    if (!buyer) {
      throw new AppError('NOT_FOUND', `Buyer ${input.buyerId} not found`, 404);
    }

    const gramsEst = (BigInt(lot.net_grams) * BigInt(input.boxesRequested)) / BigInt(Math.max(1, lot.total_boxes));
    const requiredHoldPaise = (gramsEst * serverPrice) / 1000n;
    const availableCreditPaise =
      BigInt(buyer.escrow_balance_paise) +
      BigInt(buyer.approved_credit_paise) -
      BigInt(buyer.unsettled_payables_paise) -
      BigInt(buyer.active_holds_paise);

    if (requiredHoldPaise > availableCreditPaise) {
      throw new AppError(
        'CONFLICT',
        `Dutch stop hold (${requiredHoldPaise.toString()} paise) exceeds available trading limit (${availableCreditPaise.toString()} paise) for #${buyer.paddle_no} ${buyer.buyer_name}`,
        409
      );
    }

    const buyerActiveHoldsPaise =
      requiredHoldPaise > 0n
        ? await adjustFloorBuyerHoldsInTx(tx, tenantId, buyer.buyer_id, requiredHoldPaise)
        : buyer.active_holds_paise;

    const bidId = `BID-${crypto.randomUUID().slice(0, 12).toUpperCase()}`;
    const bidRow = {
      bid_id: bidId,
      tenant_id: tenantId,
      floor_id: floor.floor_id,
      lot_id: lot.lot_id,
      buyer_id: buyer.buyer_id,
      paddle_no: buyer.paddle_no,
      buyer_name: buyer.buyer_name,
      boxes_requested: input.boxesRequested,
      price_per_kg_paise: serverPrice.toString(),
      hold_paise: requiredHoldPaise.toString(),
      status: 'ACTIVE' as const,
      submitted_by_user_id: claims.sub,
      submitted_by_name: claims.fullName,
      created_at: receiptNowIso,
    };
    await insertLiveFloorBidOnFloorInTx(tx, bidRow);

    const stoppedFloor = await updateAuctionFloorStateInTx(tx, {
      tenantId,
      floorId: floor.floor_id,
      activeLotId: floor.active_lot_id,
      auctionMode: 'DUTCH_CLOCK',
      dutchStartPricePaise: floor.dutch_start_price_paise,
      dutchFloorPricePaise: floor.dutch_floor_price_paise,
      dutchStepPaise: floor.dutch_step_paise,
      dutchIntervalSec: floor.dutch_interval_sec,
      dutchStartedAt: floor.dutch_started_at,
      dutchStoppedAt: receiptNowIso,
      dutchWinnerBidId: bidId,
      updatedAt: receiptNowIso,
    });

    await auditInTx(tx, {
      tenantId,
      actorUserId: claims.sub,
      actorRole: claims.role,
      actionCode: 'DUTCH_CLOCK_STOPPED_ATOMIC',
      targetType: 'LIVE_FLOOR_BID',
      targetId: bidId,
      details: {
        floorId: floor.floor_id,
        floorCode: floor.floor_code,
        sessionId: openSession.session_id,
        lotId: lot.lot_id,
        buyerId: buyer.buyer_id,
        boxesRequested: input.boxesRequested,
        serverComputedPricePaise: serverPrice.toString(),
        elapsedTicks: computed.elapsedTicks,
        reachedFloor: computed.reachedFloor,
        floorWarningTriggered,
        holdPaise: requiredHoldPaise.toString(),
      },
    });

    const refreshedFloor = await hydrateFloorState(tx, stoppedFloor, receiptNowMs);
    return {
      winningBid: toFloorLiveBidView({ ...bidRow, resolved_at: null }),
      serverComputedPricePaise: serverPrice.toString(),
      elapsedTicks: computed.elapsedTicks,
      reachedFloor: computed.reachedFloor,
      floorWarningTriggered,
      buyerActiveHoldsPaise,
      floor: refreshedFloor,
      lotCode: lot.lot_code,
      serverTimeIso: receiptNowIso,
    };
  });
}
