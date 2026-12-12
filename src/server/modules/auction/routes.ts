import { route } from '@server/platform/http-route.ts';
import { publishHarbourRealtimeEvent } from '@server/modules/realtime/index.ts';
import { ALL_ROLES } from '@shared/contracts/rbac.ts';
import type { AuctionMode } from '@shared/ids.ts';
import {
  AcquireSessionLeaseBodySchema,
  AllocateLotParamsSchema,
  AllocateSaleBodySchema,
  CloseSessionBodySchema,
  CreateAuctionFloorBodySchema,
  FloorBidParamsSchema,
  FloorQuerySchema,
  ListAllocationsQuerySchema,
  PlaceFloorBidBodySchema,
  SessionIdParamsSchema,
  SetActiveFloorLotBodySchema,
  StartDutchClockBodySchema,
  StopDutchClockBodySchema,
} from './schemas.ts';
import {
  acquireOrRenewSessionLeaderLease,
  cancelPersistedFloorBidAndReleaseHold,
  closeAuctionSession,
  createTenantAuctionFloor,
  executeLotAllocation,
  getPersistedAuctionFloorState,
  listAllocationsKeyset,
  listTenantAuctionFloors,
  placePersistedFloorBidWithEscrowHold,
  setPersistedActiveFloorLot,
  startServerDutchClock,
  stopServerDutchClockAtomically,
} from './service.ts';

export const auctionRoutes = [
  route({
    method: 'GET',
    path: '/api/v1/allocations',
    roles: ALL_ROLES,
    summary: 'List statutory sale allocations (keyset paginated & role-scoped before limit)',
    tags: ['auction'],
    query: ListAllocationsQuerySchema,
    handler: async (ctx) => {
      const auth = ctx.auth!;
      const scopedBuyerId =
        auth.role === 'WHOLESALE_BUYER' && auth.entityRefId
          ? auth.entityRefId
          : ctx.query.buyerId;
      const scopedFishermanId =
        auth.role === 'FISHERMAN_BOAT_OWNER' && auth.entityRefId
          ? auth.entityRefId
          : ctx.query.fishermanId;

      const page = await listAllocationsKeyset(ctx.db, {
        tenantId: auth.tenantId,
        cursor: ctx.query.cursor,
        limit: ctx.query.limit,
        buyerId: scopedBuyerId,
        fishermanId: scopedFishermanId,
        lotId: ctx.query.lotId,
        sessionId: ctx.query.sessionId,
      });
      return {
        status: 200,
        body: page,
        enableEtag: true,
      };
    },
  }),

  route({
    method: 'GET',
    path: '/api/v1/auction/floors',
    roles: ALL_ROLES,
    summary: 'List all active auction floors/pits for this harbour with live lot and server Dutch clock state',
    tags: ['auction'],
    handler: async (ctx) => {
      const floors = await listTenantAuctionFloors(ctx.db, ctx.auth!.tenantId);
      return { floors, serverTimeIso: new Date().toISOString() };
    },
  }),

  route({
    method: 'POST',
    path: '/api/v1/auction/floors',
    roles: ['HARBOUR_ADMIN', 'SUPER_ADMIN'],
    summary: 'Create an additional auction point (pit/hall) with independent floor state, sessions, and SSE channel',
    tags: ['auction'],
    body: CreateAuctionFloorBodySchema,
    audit: 'AUCTION_FLOOR_CREATED',
    handler: async (ctx) => {
      const floor = await createTenantAuctionFloor(ctx.db, ctx.auth!, {
        floorCode: ctx.body.floorCode,
        nameEn: ctx.body.nameEn,
        nameMl: ctx.body.nameMl,
        auctionMode: ctx.body.auctionMode as AuctionMode,
        minBidIncrementPaise: ctx.body.minBidIncrementPaise,
      });
      publishHarbourRealtimeEvent({
        db: ctx.rawDb,
        tenantId: ctx.auth!.tenantId,
        floorId: floor.floorId,
        type: 'AUCTION_BLOCK_UPDATED',
        targetId: floor.floorId,
        actorName: ctx.auth!.fullName,
        summary: `Auction floor ${floor.floorCode} (${floor.floorNameEn}) provisioned`,
      });
      return { status: 201, body: floor };
    },
  }),

  route({
    method: 'GET',
    path: '/api/v1/auction/floor',
    roles: ALL_ROLES,
    summary:
      'Fetch PostgreSQL-persisted live auction block state for a floor (defaults to primary pit), Dutch clock parameters, and active escrow-backed bids',
    tags: ['auction'],
    query: FloorQuerySchema,
    handler: async (ctx) =>
      getPersistedAuctionFloorState(ctx.db, ctx.auth!.tenantId, ctx.query.floorId),
  }),

  route({
    method: 'POST',
    path: '/api/v1/auction/floor/active-lot',
    roles: ['LICENSED_AUCTIONEER', 'HARBOUR_ADMIN', 'SUPER_ADMIN'],
    summary:
      'Persist and broadcast active lot on a specific auction floor to Pit Pads, Buyer terminals, and Harbour TV displays',
    tags: ['auction'],
    body: SetActiveFloorLotBodySchema,
    handler: async (ctx) => {
      const { state, lotCode } = await setPersistedActiveFloorLot(ctx.db, ctx.auth!, {
        floorId: ctx.body.floorId,
        lotId: ctx.body.lotId,
        auctionMode: ctx.body.auctionMode as AuctionMode,
        minBidIncrementPaise: ctx.body.minBidIncrementPaise,
        dutchStartPricePaise: ctx.body.dutchStartPricePaise ?? null,
        dutchFloorPricePaise: ctx.body.dutchFloorPricePaise ?? null,
        dutchStepPaise: ctx.body.dutchStepPaise ?? null,
        dutchIntervalSec: ctx.body.dutchIntervalSec ?? 3,
      });

      publishHarbourRealtimeEvent({
        db: ctx.rawDb,
        tenantId: ctx.auth!.tenantId,
        floorId: state.floorId,
        type: 'AUCTION_BLOCK_UPDATED',
        targetId: ctx.body.lotId ?? state.floorId,
        actorName: ctx.auth!.fullName,
        summary: ctx.body.lotId
          ? `[${state.floorCode}] Lot ${lotCode} is now live on the auction block (${ctx.body.auctionMode})`
          : `[${state.floorCode}] Auction block placed on standby`,
      });

      return state;
    },
  }),

  route({
    method: 'POST',
    path: '/api/v1/auction/floor/bid',
    roles: ['WHOLESALE_BUYER', 'LICENSED_AUCTIONEER', 'HARBOUR_ADMIN', 'SUPER_ADMIN'],
    summary:
      'Submit credit-verified live floor bid enforcing active-lot, inspection clearance, open session, s.19 floor, and English minimum increment',
    tags: ['auction'],
    body: PlaceFloorBidBodySchema,
    handler: async (ctx) => {
      const out = await placePersistedFloorBidWithEscrowHold(ctx.db, ctx.auth!, ctx.body);
      const rupeesPerKg = (Number(BigInt(out.bid.pricePerKgPaise)) / 100).toFixed(0);
      publishHarbourRealtimeEvent({
        db: ctx.rawDb,
        tenantId: ctx.auth!.tenantId,
        floorId: out.floor.floorId,
        type: 'REMOTE_BID_RECEIVED',
        targetId: out.bid.lotId,
        actorName: `#${out.bid.paddleNo} ${out.bid.buyerName}`,
        summary: `[${out.floor.floorCode}] Live bid ₹${rupeesPerKg}/kg (${out.bid.boxesRequested} boxes) on ${out.lotCode}`,
      });

      return {
        status: 201,
        body: {
          bid: out.bid,
          floor: out.floor,
          buyerActiveHoldsPaise: out.buyerActiveHoldsPaise,
          floorWarningTriggered: out.floorWarningTriggered,
        },
      };
    },
  }),

  route({
    method: 'POST',
    path: '/api/v1/auction/floor/dutch/start',
    roles: ['LICENSED_AUCTIONEER', 'HARBOUR_ADMIN', 'SUPER_ADMIN'],
    summary: 'Start a server-authoritative descending Dutch clock on an auction floor for an inspected active lot',
    tags: ['auction'],
    body: StartDutchClockBodySchema,
    audit: 'DUTCH_CLOCK_STARTED',
    handler: async (ctx) => {
      const out = await startServerDutchClock(ctx.db, ctx.auth!, ctx.body);
      publishHarbourRealtimeEvent({
        db: ctx.rawDb,
        tenantId: ctx.auth!.tenantId,
        floorId: out.floor.floorId,
        type: 'AUCTION_BLOCK_UPDATED',
        targetId: out.floor.activeLotId ?? out.floor.floorId,
        actorName: ctx.auth!.fullName,
        summary: `[${out.floor.floorCode}] Dutch clock started for ${out.lotCode}`,
      });
      return out.floor;
    },
  }),

  route({
    method: 'POST',
    path: '/api/v1/auction/floor/dutch/stop',
    roles: ['WHOLESALE_BUYER', 'LICENSED_AUCTIONEER', 'HARBOUR_ADMIN', 'SUPER_ADMIN'],
    summary:
      'Atomically stop a running Dutch clock using server-computed price at receipt time (first valid stop wins; client price ignored)',
    tags: ['auction'],
    body: StopDutchClockBodySchema,
    audit: 'DUTCH_CLOCK_STOPPED_ATOMIC',
    handler: async (ctx) => {
      const out = await stopServerDutchClockAtomically(ctx.db, ctx.auth!, ctx.body);
      const rupeesPerKg = (Number(BigInt(out.serverComputedPricePaise)) / 100).toFixed(0);
      publishHarbourRealtimeEvent({
        db: ctx.rawDb,
        tenantId: ctx.auth!.tenantId,
        floorId: out.floor.floorId,
        type: 'REMOTE_BID_RECEIVED',
        targetId: out.winningBid.lotId,
        actorName: `#${out.winningBid.paddleNo} ${out.winningBid.buyerName}`,
        summary: `[${out.floor.floorCode}] Dutch clock stopped at ₹${rupeesPerKg}/kg (${out.winningBid.boxesRequested} boxes) on ${out.lotCode}`,
      });
      return {
        status: 201,
        body: {
          winningBid: out.winningBid,
          serverComputedPricePaise: out.serverComputedPricePaise,
          elapsedTicks: out.elapsedTicks,
          reachedFloor: out.reachedFloor,
          floorWarningTriggered: out.floorWarningTriggered,
          buyerActiveHoldsPaise: out.buyerActiveHoldsPaise,
          floor: out.floor,
          serverTimeIso: out.serverTimeIso,
        },
      };
    },
  }),

  route({
    method: 'DELETE',
    path: '/api/v1/auction/floor/bids/:bidId',
    roles: ['WHOLESALE_BUYER', 'LICENSED_AUCTIONEER', 'HARBOUR_ADMIN', 'SUPER_ADMIN'],
    summary: 'Cancel an active floor bid and atomically release reserved buyer escrow hold',
    tags: ['auction'],
    params: FloorBidParamsSchema,
    handler: async (ctx) => {
      const result = await cancelPersistedFloorBidAndReleaseHold(
        ctx.db,
        ctx.auth!,
        ctx.params.bidId
      );
      publishHarbourRealtimeEvent({
        db: ctx.rawDb,
        tenantId: ctx.auth!.tenantId,
        type: 'AUCTION_BLOCK_UPDATED',
        targetId: result.lotId,
        actorName: ctx.auth!.fullName,
        summary: `Floor bid ${result.bidId} cancelled and escrow hold released`,
      });
      return result;
    },
  }),

  route({
    method: 'POST',
    path: '/api/v1/auction/sessions/:sessionId/lease',
    roles: ['LICENSED_AUCTIONEER', 'HARBOUR_ADMIN', 'SUPER_ADMIN'],
    summary:
      'Acquire, renew, or fail over an auction session leader lease (monotonically bumps fencing_token on election/takeover)',
    tags: ['auction'],
    params: SessionIdParamsSchema,
    body: AcquireSessionLeaseBodySchema,
    audit: 'SESSION_LEADER_ELECTED',
    handler: async (ctx) => {
      const lease = await acquireOrRenewSessionLeaderLease(
        ctx.db,
        ctx.auth!,
        ctx.params.sessionId,
        ctx.body
      );
      if (lease.action !== 'RENEWED') {
        publishHarbourRealtimeEvent({
          db: ctx.rawDb,
          tenantId: ctx.auth!.tenantId,
          floorId: lease.floorId ?? undefined,
          type: 'AUCTION_BLOCK_UPDATED',
          targetId: lease.sessionId,
          actorName: ctx.auth!.fullName,
          summary: `Session ${lease.sessionId} leader ${lease.action.toLowerCase()} -> ${lease.leaderDeviceId} (epoch #${lease.fencingToken})`,
        });
      }
      return lease;
    },
  }),

  route({
    method: 'POST',
    path: '/api/v1/auction/sessions/:sessionId/close',
    roles: ['LICENSED_AUCTIONEER', 'HARBOUR_ADMIN', 'SUPER_ADMIN'],
    summary:
      'Close an open auction session, release remaining floor holds, mark unsold boxes per tenant policy, and compute clearing summary',
    tags: ['auction'],
    params: SessionIdParamsSchema,
    body: CloseSessionBodySchema,
    audit: 'AUCTION_SESSION_CLOSED',
    handler: async (ctx) => {
      const closed = await closeAuctionSession(
        ctx.db,
        ctx.auth!,
        ctx.params.sessionId,
        ctx.body
      );
      publishHarbourRealtimeEvent({
        db: ctx.rawDb,
        tenantId: ctx.auth!.tenantId,
        floorId: closed.floorId ?? undefined,
        type: 'AUCTION_BLOCK_UPDATED',
        targetId: closed.sessionId,
        actorName: ctx.auth!.fullName,
        summary: `Auction session ${closed.sessionId} closed (${closed.summary.allocationCount} allocations settled, ${closed.unsoldSummary.unsoldBoxesTotal} unsold boxes)`,
      });
      return closed;
    },
  }),

  route({
    method: 'POST',
    path: '/api/v1/lots/:lotId/allocate',
    roles: ['LICENSED_AUCTIONEER', 'HARBOUR_ADMIN'],
    summary:
      'Execute atomic statutory lot sale allocation, release floor escrow holds, and post 5% split journal (§7)',
    tags: ['auction'],
    params: AllocateLotParamsSchema,
    body: AllocateSaleBodySchema,
    idempotent: 'required',
    audit: 'LOT_SALE_ALLOCATED',
    handler: async (ctx) => {
      const out = await executeLotAllocation(
        ctx.db,
        ctx.auth!,
        ctx.params.lotId,
        ctx.idempotencyKey!,
        {
          ...ctx.body,
          auctionMode: ctx.body.auctionMode as AuctionMode,
        }
      );
      if (out.status === 201) {
        const soldBoxes = ctx.body.boxesAllocated ?? ctx.body.boxesRequested ?? 1;
        publishHarbourRealtimeEvent({
          db: ctx.rawDb,
          tenantId: ctx.auth!.tenantId,
          type: 'LOT_ALLOCATED',
          targetId: ctx.params.lotId,
          actorName: ctx.auth!.fullName,
          summary: `Sale allocated on lot ${ctx.params.lotId} (${soldBoxes} boxes)`,
        });
      }
      return {
        status: out.status,
        body: out.body,
      };
    },
  }),
];
