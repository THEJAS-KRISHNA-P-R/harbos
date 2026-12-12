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
import {
  adjustBuyerActiveHoldsInTx,
  fetchAllocationsKeysetPage,
  lockFloorBidByIdInTx,
  markFloorBidStatusInTx,
} from './repo.ts';
export {
  acquireOrRenewSessionLeaderLease,
  closeAuctionSession,
} from './session-service.ts';
export {
  createTenantAuctionFloor,
  getPersistedAuctionFloorState,
  listTenantAuctionFloors,
  placePersistedFloorBidWithEscrowHold,
  setPersistedActiveFloorLot,
  startServerDutchClock,
  stopServerDutchClockAtomically,
  type MultiFloorLiveState,
} from '@server/modules/floors/index.ts';

export async function listAllocationsKeyset(
  db: DbPort,
  params: {
    tenantId: string;
    cursor?: string | undefined;
    limit?: number | undefined;
    buyerId?: string | undefined;
    fishermanId?: string | undefined;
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
    fishermanId: params.fishermanId,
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
    overrideReason?: string | undefined;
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
          ...(input.overrideReason ? { overrideReason: input.overrideReason } : {}),
          actorUserId: claims.sub,
          actorRole: claims.role,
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
