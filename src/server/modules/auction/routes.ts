import { route } from '@server/platform/http-route.ts';
import { publishHarbourRealtimeEvent } from '@server/modules/realtime/index.ts';
import { ALL_ROLES } from '@shared/contracts/rbac.ts';
import type { AuctionMode } from '@shared/ids.ts';
import {
  AcquireSessionLeaseBodySchema,
  AllocateLotParamsSchema,
  AllocateSaleBodySchema,
  CloseSessionBodySchema,
  FloorBidParamsSchema,
  ListAllocationsQuerySchema,
  PlaceFloorBidBodySchema,
  SessionIdParamsSchema,
  SetActiveFloorLotBodySchema,
} from './schemas.ts';
import {
  acquireOrRenewSessionLeaderLease,
  cancelPersistedFloorBidAndReleaseHold,
  closeAuctionSession,
  executeLotAllocation,
  getPersistedAuctionFloorState,
  listAllocationsKeyset,
  placePersistedFloorBidWithEscrowHold,
  setPersistedActiveFloorLot,
} from './service.ts';

export const auctionRoutes = [
  route({
    method: 'GET',
    path: '/api/v1/allocations',
    roles: ALL_ROLES,
    summary: 'List statutory sale allocations (keyset paginated & filterable)',
    tags: ['auction'],
    query: ListAllocationsQuerySchema,
    handler: async (ctx) => {
      const page = await listAllocationsKeyset(ctx.db, {
        tenantId: ctx.auth!.tenantId,
        cursor: ctx.query.cursor,
        limit: ctx.query.limit,
        buyerId: ctx.query.buyerId,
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
    path: '/api/v1/auction/floor',
    roles: ALL_ROLES,
    summary:
      'Fetch PostgreSQL-persisted live auction block state, Dutch clock parameters, and active escrow-backed bids',
    tags: ['auction'],
    handler: async (ctx) => getPersistedAuctionFloorState(ctx.db, ctx.auth!.tenantId),
  }),

  route({
    method: 'POST',
    path: '/api/v1/auction/floor/active-lot',
    roles: ['LICENSED_AUCTIONEER', 'HARBOUR_ADMIN', 'SUPER_ADMIN'],
    summary:
      'Persist and broadcast active lot on the auction block to all Pit Pads, Buyer terminals, and Harbour TV displays',
    tags: ['auction'],
    body: SetActiveFloorLotBodySchema,
    handler: async (ctx) => {
      const { state, lotCode } = await setPersistedActiveFloorLot(ctx.db, ctx.auth!, {
        lotId: ctx.body.lotId,
        auctionMode: ctx.body.auctionMode as AuctionMode,
        dutchStartPricePaise: ctx.body.dutchStartPricePaise ?? null,
        dutchStepPaise: ctx.body.dutchStepPaise ?? null,
        dutchIntervalSec: ctx.body.dutchIntervalSec ?? 3,
      });

      publishHarbourRealtimeEvent({
        db: ctx.rawDb,
        tenantId: ctx.auth!.tenantId,
        type: 'AUCTION_BLOCK_UPDATED',
        targetId: ctx.body.lotId ?? undefined,
        actorName: ctx.auth!.fullName,
        summary: ctx.body.lotId
          ? `Lot ${lotCode} is now live on the auction block (${ctx.body.auctionMode})`
          : 'Auction block placed on standby',
      });

      return state;
    },
  }),

  route({
    method: 'POST',
    path: '/api/v1/auction/floor/bid',
    roles: ['WHOLESALE_BUYER', 'LICENSED_AUCTIONEER', 'HARBOUR_ADMIN', 'SUPER_ADMIN'],
    summary:
      'Submit credit-verified live floor bid with atomic buyer escrow hold reservation in PostgreSQL',
    tags: ['auction'],
    body: PlaceFloorBidBodySchema,
    handler: async (ctx) => {
      const out = await placePersistedFloorBidWithEscrowHold(ctx.db, ctx.auth!, ctx.body);
      const rupeesPerKg = (Number(BigInt(out.bid.pricePerKgPaise)) / 100).toFixed(0);
      publishHarbourRealtimeEvent({
        db: ctx.rawDb,
        tenantId: ctx.auth!.tenantId,
        type: 'REMOTE_BID_RECEIVED',
        targetId: out.bid.lotId,
        actorName: `#${out.bid.paddleNo} ${out.bid.buyerName}`,
        summary: `Live bid ₹${rupeesPerKg}/kg (${out.bid.boxesRequested} boxes) on ${out.lotCode}`,
      });

      return {
        status: 201,
        body: {
          bid: out.bid,
          floor: out.floor,
          buyerActiveHoldsPaise: out.buyerActiveHoldsPaise,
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
    summary: 'Close an open auction session, release remaining floor holds, and compute clearing summary',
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
        type: 'AUCTION_BLOCK_UPDATED',
        targetId: closed.sessionId,
        actorName: ctx.auth!.fullName,
        summary: `Auction session ${closed.sessionId} closed (${closed.summary.allocationCount} allocations settled)`,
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
