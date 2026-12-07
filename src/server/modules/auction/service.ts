import crypto from 'node:crypto';
import { auditInTx, type DbPort } from '@server/ports/db.ts';
import { AppError } from '@server/platform/errors.ts';
import type { AuthSessionClaims } from '@server/platform/auth.ts';
import { executeWithDbIdempotency } from '@server/platform/idempotency.ts';
import {
  buildKeysetPage,
  decodeKeysetCursor,
  normalizeKeysetLimit,
  type KeysetPage,
} from '@server/platform/pagination.ts';
import {
  allocateLotSale,
  computeAllocationRequestHash,
  invalidateLedgerAuditSqlLruCache,
} from '@server/modules/ledger/index.ts';
import type { AuctionMode } from '@shared/ids.ts';
import type { LiveAuctionFloorState, LiveFloorBid } from './floor-state.ts';
import {
  adjustBuyerActiveHoldsInTx,
  fetchAllocationsKeysetPage,
  fetchPersistedLiveFloorState,
  findFloorLotForTenant,
  insertLiveFloorBidInTx,
  lockActiveBuyerBidsOnLotInTx,
  lockFloorBidByIdInTx,
  lockFloorBuyerForBidInTx,
  lockFloorLotForBidInTx,
  markFloorBidStatusInTx,
  upsertPersistedLiveFloorStateInTx,
  type LiveFloorBidRow,
  type LiveFloorStateRow,
} from './repo.ts';
export {
  acquireOrRenewSessionLeaderLease,
  closeAuctionSession,
} from './session-service.ts';

function toLiveFloorBid(row: LiveFloorBidRow): LiveFloorBid & {
  readonly holdPaise: string;
  readonly status: LiveFloorBidRow['status'];
} {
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

function toLiveFloorState(
  tenantId: string,
  stateRow: LiveFloorStateRow | null,
  bidRows: ReadonlyArray<LiveFloorBidRow>
): LiveAuctionFloorState {
  if (!stateRow) {
    return {
      tenantId,
      activeLotId: bidRows[0]?.lot_id ?? null,
      auctionMode: 'PHYSICAL_SHOUT',
      dutchStartPricePaise: null,
      dutchStepPaise: null,
      dutchIntervalSec: 3,
      dutchStartedAtIso: null,
      bids: bidRows.map(toLiveFloorBid),
      updatedAtIso: bidRows[0]?.created_at ?? new Date().toISOString(),
    };
  }
  return {
    tenantId: stateRow.tenant_id,
    activeLotId: stateRow.active_lot_id,
    auctionMode: stateRow.auction_mode,
    dutchStartPricePaise: stateRow.dutch_start_price_paise,
    dutchStepPaise: stateRow.dutch_step_paise,
    dutchIntervalSec: stateRow.dutch_interval_sec,
    dutchStartedAtIso: stateRow.dutch_started_at,
    bids: bidRows.map(toLiveFloorBid),
    updatedAtIso: stateRow.updated_at,
  };
}

export async function listAllocationsKeyset(
  db: DbPort,
  params: {
    tenantId: string;
    cursor?: string | undefined;
    limit?: number | undefined;
    buyerId?: string | undefined;
    lotId?: string | undefined;
    sessionId?: string | undefined;
  }
): Promise<KeysetPage<Record<string, unknown>>> {
  const limit = normalizeKeysetLimit(params.limit, 50, 200);
  const cursor = params.cursor ? decodeKeysetCursor(params.cursor) : null;
  const rows = await fetchAllocationsKeysetPage(db, {
    tenantId: params.tenantId,
    limitPlusOne: limit + 1,
    cursor,
    buyerId: params.buyerId,
    lotId: params.lotId,
    sessionId: params.sessionId,
  });
  return buildKeysetPage(
    rows,
    limit,
    (r) => String(r.created_at),
    (r) => String(r.allocation_id)
  );
}

export async function getPersistedAuctionFloorState(
  db: DbPort,
  tenantId: string
): Promise<LiveAuctionFloorState> {
  const { state, bids } = await fetchPersistedLiveFloorState(db, tenantId);
  return toLiveFloorState(tenantId, state, bids);
}

export async function setPersistedActiveFloorLot(
  db: DbPort,
  claims: AuthSessionClaims,
  input: {
    lotId: string | null;
    auctionMode: AuctionMode;
    dutchStartPricePaise?: string | null | undefined;
    dutchStepPaise?: string | null | undefined;
    dutchIntervalSec?: number | undefined;
  }
): Promise<{ state: LiveAuctionFloorState; lotCode: string }> {
  const tenantId = claims.tenantId;
  const nowIso = new Date().toISOString();

  return db.transaction(async (tx) => {
    let lotCode = 'Standby';
    if (input.lotId) {
      const lot = await findFloorLotForTenant(tx, tenantId, input.lotId);
      if (!lot) {
        throw new AppError('NOT_FOUND', `Lot ${input.lotId} not found for this harbour`, 404);
      }
      if (lot.inspection_grade === 'REJECTED_UNFIT') {
        throw new AppError(
          'LOT_REJECTED_UNFIT_S21',
          'Rejected unfit lots cannot be placed on the auction block',
          409
        );
      }
      lotCode = lot.lot_code;
    }

    const row: LiveFloorStateRow = {
      tenant_id: tenantId,
      active_lot_id: input.lotId,
      auction_mode: input.auctionMode,
      dutch_start_price_paise:
        input.auctionMode === 'DUTCH_CLOCK' ? (input.dutchStartPricePaise ?? null) : null,
      dutch_step_paise:
        input.auctionMode === 'DUTCH_CLOCK' ? (input.dutchStepPaise ?? '1000') : null,
      dutch_interval_sec: Math.max(1, Math.min(30, input.dutchIntervalSec ?? 3)),
      dutch_started_at: input.auctionMode === 'DUTCH_CLOCK' ? nowIso : null,
      updated_at: nowIso,
    };

    await upsertPersistedLiveFloorStateInTx(tx, row);
    const { state, bids } = await fetchPersistedLiveFloorState(tx, tenantId);
    return {
      state: toLiveFloorState(tenantId, state, bids),
      lotCode,
    };
  });
}

export async function placePersistedFloorBidWithEscrowHold(
  db: DbPort,
  claims: AuthSessionClaims,
  input: {
    lotId: string;
    buyerId: string;
    boxesRequested: number;
    pricePerKgPaise: number | string;
  }
): Promise<{
  bid: LiveFloorBid & { readonly holdPaise: string; readonly status: LiveFloorBidRow['status'] };
  floor: LiveAuctionFloorState;
  lotCode: string;
  buyerActiveHoldsPaise: string;
}> {
  const tenantId = claims.tenantId;
  if (
    claims.role === 'WHOLESALE_BUYER' &&
    claims.entityRefId &&
    claims.entityRefId !== input.buyerId
  ) {
    throw new AppError(
      'FORBIDDEN',
      'Buyers may only place live bids using their own registered paddle',
      403
    );
  }

  const pricePerKgPaise = BigInt(String(input.pricePerKgPaise));
  const nowIso = new Date().toISOString();

  return db.transaction(async (tx) => {
    // Lock hierarchy matches allocateLotSale: lot FOR UPDATE -> buyer FOR UPDATE (deadlock-free)
    const lot = await lockFloorLotForBidInTx(tx, tenantId, input.lotId);
    if (!lot) {
      throw new AppError('NOT_FOUND', `Lot ${input.lotId} not found`, 404);
    }
    if (lot.inspection_grade === 'REJECTED_UNFIT') {
      throw new AppError(
        'LOT_REJECTED_UNFIT_S21',
        'This lot failed quality inspection and cannot accept bids',
        409
      );
    }
    if (lot.status === 'FULLY_SOLD' || lot.available_boxes < input.boxesRequested) {
      throw new AppError(
        'CONFLICT',
        `Only ${lot.available_boxes} boxes remain on lot ${lot.lot_code}`,
        409
      );
    }

    const buyer = await lockFloorBuyerForBidInTx(tx, tenantId, input.buyerId);
    if (!buyer) {
      throw new AppError('NOT_FOUND', `Buyer ${input.buyerId} not found`, 404);
    }

    // Release any previous ACTIVE bid holds by this same buyer on this lot before reserving the new hold
    const priorBuyerBids = await lockActiveBuyerBidsOnLotInTx(
      tx,
      tenantId,
      lot.lot_id,
      buyer.buyer_id
    );
    let priorHoldToRelease = 0n;
    for (const prevBid of priorBuyerBids) {
      priorHoldToRelease += BigInt(prevBid.hold_paise);
      await markFloorBidStatusInTx(tx, tenantId, prevBid.bid_id, 'OUTBID', nowIso);
    }

    const gramsEst =
      (BigInt(lot.net_grams) * BigInt(input.boxesRequested)) /
      BigInt(Math.max(1, lot.total_boxes));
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
        ? await adjustBuyerActiveHoldsInTx(tx, tenantId, buyer.buyer_id, netHoldDelta)
        : buyer.active_holds_paise;

    const bidRow: Omit<LiveFloorBidRow, 'resolved_at'> = {
      bid_id: `BID-${crypto.randomUUID().slice(0, 12).toUpperCase()}`,
      tenant_id: tenantId,
      lot_id: lot.lot_id,
      buyer_id: buyer.buyer_id,
      paddle_no: buyer.paddle_no,
      buyer_name: buyer.buyer_name,
      boxes_requested: input.boxesRequested,
      price_per_kg_paise: pricePerKgPaise.toString(),
      hold_paise: requiredHoldPaise.toString(),
      status: 'ACTIVE',
      submitted_by_user_id: claims.sub,
      submitted_by_name: claims.fullName,
      created_at: nowIso,
    };
    await insertLiveFloorBidInTx(tx, bidRow);

    const existingFloor = await fetchPersistedLiveFloorState(tx, tenantId);
    if (!existingFloor.state) {
      await upsertPersistedLiveFloorStateInTx(tx, {
        tenant_id: tenantId,
        active_lot_id: lot.lot_id,
        auction_mode: 'HYBRID_REMOTE',
        dutch_start_price_paise: null,
        dutch_step_paise: null,
        dutch_interval_sec: 3,
        dutch_started_at: null,
        updated_at: nowIso,
      });
    }

    await auditInTx(tx, {
      tenantId,
      actorUserId: claims.sub,
      actorRole: claims.role,
      actionCode: 'FLOOR_BID_ESCROW_HOLD_PLACED',
      targetType: 'LIVE_FLOOR_BID',
      targetId: bidRow.bid_id,
      details: {
        lotId: lot.lot_id,
        buyerId: buyer.buyer_id,
        boxesRequested: input.boxesRequested,
        pricePerKgPaise: pricePerKgPaise.toString(),
        holdPaise: requiredHoldPaise.toString(),
        buyerActiveHoldsPaise,
      },
    });

    const refreshed = await fetchPersistedLiveFloorState(tx, tenantId);
    return {
      bid: toLiveFloorBid({ ...bidRow, resolved_at: null }),
      floor: toLiveFloorState(tenantId, refreshed.state, refreshed.bids),
      lotCode: lot.lot_code,
      buyerActiveHoldsPaise,
    };
  });
}

export async function cancelPersistedFloorBidAndReleaseHold(
  db: DbPort,
  claims: AuthSessionClaims,
  bidId: string
): Promise<{
  bidId: string;
  lotId: string;
  buyerId: string;
  releasedHoldPaise: string;
  buyerActiveHoldsPaise: string;
  status: 'CANCELLED';
}> {
  const tenantId = claims.tenantId;
  const nowIso = new Date().toISOString();

  return db.transaction(async (tx) => {
    const bid = await lockFloorBidByIdInTx(tx, tenantId, bidId);
    if (!bid) {
      throw new AppError('NOT_FOUND', `Floor bid ${bidId} not found`, 404);
    }
    if (
      claims.role === 'WHOLESALE_BUYER' &&
      claims.entityRefId &&
      claims.entityRefId !== bid.buyer_id
    ) {
      throw new AppError('FORBIDDEN', 'Buyers may only cancel their own active bids', 403);
    }
    if (bid.status !== 'ACTIVE') {
      throw new AppError(
        'CONFLICT',
        `Floor bid ${bidId} is already ${bid.status} and cannot be cancelled`,
        409
      );
    }

    const holdPaise = BigInt(bid.hold_paise);
    const buyerActiveHoldsPaise =
      holdPaise > 0n
        ? await adjustBuyerActiveHoldsInTx(tx, tenantId, bid.buyer_id, -holdPaise)
        : '0';
    await markFloorBidStatusInTx(tx, tenantId, bid.bid_id, 'CANCELLED', nowIso);

    await auditInTx(tx, {
      tenantId,
      actorUserId: claims.sub,
      actorRole: claims.role,
      actionCode: 'FLOOR_BID_ESCROW_HOLD_RELEASED',
      targetType: 'LIVE_FLOOR_BID',
      targetId: bid.bid_id,
      details: {
        lotId: bid.lot_id,
        buyerId: bid.buyer_id,
        releasedHoldPaise: holdPaise.toString(),
        buyerActiveHoldsPaise,
      },
    });

    return {
      bidId: bid.bid_id,
      lotId: bid.lot_id,
      buyerId: bid.buyer_id,
      releasedHoldPaise: holdPaise.toString(),
      buyerActiveHoldsPaise,
      status: 'CANCELLED',
    };
  });
}

export async function executeLotAllocation(
  db: DbPort,
  claims: AuthSessionClaims,
  lotId: string,
  idempotencyKey: string,
  input: {
    sessionId: string;
    auctionMode: AuctionMode;
    auctioneerLicenceId: string;
    buyerId: string;
    boxesAllocated?: number | undefined;
    boxesRequested?: number | undefined;
    pricePerKgPaise: number | string;
    fencingToken: number;
    governmentPermissionRef?: string | undefined;
  }
) {
  if (
    claims.role === 'LICENSED_AUCTIONEER' &&
    claims.entityRefId &&
    claims.entityRefId !== input.auctioneerLicenceId
  ) {
    throw new AppError(
      'FORBIDDEN',
      `Licensed auctioneer (${claims.sub}) is bound to licence ${claims.entityRefId} and cannot impersonate licence ${input.auctioneerLicenceId}.`,
      403
    );
  }

  const boxesRequested = input.boxesAllocated ?? input.boxesRequested ?? 0;
  const pricePerKgPaise = BigInt(input.pricePerKgPaise);
  const requestHash = computeAllocationRequestHash({
    lotId,
    sessionId: input.sessionId,
    auctionMode: input.auctionMode,
    auctioneerLicenceId: input.auctioneerLicenceId,
    buyerId: input.buyerId,
    boxesRequested,
    pricePerKgPaise,
  });

  const idemOutcome = await db.transaction((tx) =>
    executeWithDbIdempotency(
      tx,
      {
        tenantId: claims.tenantId,
        scope: 'ALLOCATE_LOT_SALE',
        key: idempotencyKey,
        requestHash,
        defaultStatus: 201,
      },
      async () => {
        const result = await allocateLotSale(tx, {
          tenantId: claims.tenantId,
          lotId,
          sessionId: input.sessionId,
          auctionMode: input.auctionMode,
          auctioneerLicenceId: input.auctioneerLicenceId,
          buyerId: input.buyerId,
          boxesRequested,
          pricePerKgPaise,
          idempotencyKey,
          fencingToken: input.fencingToken,
          ...(input.governmentPermissionRef
            ? { governmentPermissionRef: input.governmentPermissionRef }
            : {}),
          nowIso: new Date().toISOString(),
        });
        return {
          status: result.idempotentReplay ? 200 : 201,
          body: result as Record<string, unknown> & typeof result,
        };
      }
    )
  );

  invalidateLedgerAuditSqlLruCache(claims.tenantId);
  return {
    status: idemOutcome.replayed ? 200 : idemOutcome.status,
    body: idemOutcome.body,
  };
}
