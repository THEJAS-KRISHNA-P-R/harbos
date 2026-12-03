import { route } from '@server/platform/http-route.ts';
import { AppError } from '@server/platform/errors.ts';
import { publishHarbourRealtimeEvent } from '@server/modules/realtime/index.ts';
import { ALL_ROLES } from '@shared/contracts/rbac.ts';
import type { AuctionMode } from '@shared/ids.ts';
import {
  AllocateLotParamsSchema,
  AllocateSaleBodySchema,
  ListAllocationsQuerySchema,
  PlaceFloorBidBodySchema,
  SetActiveFloorLotBodySchema,
} from './schemas.ts';
import {
  executeLotAllocation,
  listAllocationsKeyset,
} from './service.ts';
import {
  findFloorBuyerForTenant,
  findFloorLotForTenant,
} from './repo.ts';
import {
  clearTenantFloorBidsForLot,
  getTenantAuctionFloorState,
  recordTenantFloorBid,
  setTenantActiveFloorLot,
} from './floor-state.ts';

export const auctionRoutes = [
  route({
    method: 'GET',
    path: '/api/v1/allocations',
    roles: ALL_ROLES,
    summary: 'List statutory sale allocations (keyset paginated)',
    tags: ['auction'],
    query: ListAllocationsQuerySchema,
    handler: async (ctx) => {
      const page = await listAllocationsKeyset(ctx.db, {
        tenantId: ctx.auth!.tenantId,
        cursor: ctx.query.cursor,
        limit: ctx.query.limit,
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
    summary: 'Fetch authoritative live auction block state, Dutch clock parameters, and incoming remote buyer bids',
    tags: ['auction'],
    handler: async (ctx) => getTenantAuctionFloorState(ctx.auth!.tenantId),
  }),

  route({
    method: 'POST',
    path: '/api/v1/auction/floor/active-lot',
    roles: ['LICENSED_AUCTIONEER', 'HARBOUR_ADMIN', 'SUPER_ADMIN'],
    summary: 'Broadcast active lot on the auction block to all Pit Pads, Buyer terminals, and Harbour TV displays',
    tags: ['auction'],
    body: SetActiveFloorLotBodySchema,
    handler: async (ctx) => {
      const tenantId = ctx.auth!.tenantId;
      let lotCode = 'Standby';
      if (ctx.body.lotId) {
        const lot = await findFloorLotForTenant(ctx.db, tenantId, ctx.body.lotId);
        if (!lot) {
          throw new AppError('NOT_FOUND', `Lot ${ctx.body.lotId} not found for this harbour`, 404);
        }
        if (lot.inspection_grade === 'REJECTED_UNFIT') {
          throw new AppError('LOT_REJECTED_UNFIT_S21', 'Rejected unfit lots cannot be placed on the auction block', 409);
        }
        lotCode = lot.lot_code;
      }

      const nextState = setTenantActiveFloorLot({
        tenantId,
        activeLotId: ctx.body.lotId,
        auctionMode: ctx.body.auctionMode as AuctionMode,
        dutchStartPricePaise: ctx.body.dutchStartPricePaise ?? null,
        dutchStepPaise: ctx.body.dutchStepPaise ?? null,
        dutchIntervalSec: ctx.body.dutchIntervalSec ?? 3,
      });

      publishHarbourRealtimeEvent({
        tenantId,
        type: 'AUCTION_BLOCK_UPDATED',
        targetId: ctx.body.lotId ?? undefined,
        actorName: ctx.auth!.fullName,
        summary: ctx.body.lotId
          ? `Lot ${lotCode} is now live on the auction block (${ctx.body.auctionMode})`
          : 'Auction block placed on standby',
      });

      return nextState;
    },
  }),

  route({
    method: 'POST',
    path: '/api/v1/auction/floor/bid',
    roles: ['WHOLESALE_BUYER', 'LICENSED_AUCTIONEER', 'HARBOUR_ADMIN', 'SUPER_ADMIN'],
    summary: 'Submit credit-verified live floor bid for auctioneer confirmation on the Pit Pad',
    tags: ['auction'],
    body: PlaceFloorBidBodySchema,
    handler: async (ctx) => {
      const tenantId = ctx.auth!.tenantId;
      if (
        ctx.auth!.role === 'WHOLESALE_BUYER' &&
        ctx.auth!.entityRefId &&
        ctx.auth!.entityRefId !== ctx.body.buyerId
      ) {
        throw new AppError('FORBIDDEN', 'Buyers may only place live bids using their own registered paddle', 403);
      }

      const lot = await findFloorLotForTenant(ctx.db, tenantId, ctx.body.lotId);
      if (!lot) {
        throw new AppError('NOT_FOUND', `Lot ${ctx.body.lotId} not found`, 404);
      }
      if (lot.inspection_grade === 'REJECTED_UNFIT') {
        throw new AppError('LOT_REJECTED_UNFIT_S21', 'This lot failed quality inspection and cannot accept bids', 409);
      }
      if (lot.available_boxes < ctx.body.boxesRequested) {
        throw new AppError(
          'CONFLICT',
          `Only ${lot.available_boxes} boxes remain on lot ${lot.lot_code}`,
          409
        );
      }

      const buyer = await findFloorBuyerForTenant(ctx.db, tenantId, ctx.body.buyerId);
      if (!buyer) {
        throw new AppError('NOT_FOUND', `Buyer ${ctx.body.buyerId} not found`, 404);
      }

      const pricePerKgPaise = BigInt(String(ctx.body.pricePerKgPaise));
      const gramsEst =
        (BigInt(lot.net_grams) * BigInt(ctx.body.boxesRequested)) /
        BigInt(Math.max(1, lot.total_boxes));
      const estHammerPaise = (gramsEst * pricePerKgPaise) / 1000n;
      const availableCreditPaise =
        BigInt(buyer.escrow_balance_paise) +
        BigInt(buyer.approved_credit_paise) -
        BigInt(buyer.unsettled_payables_paise) -
        BigInt(buyer.active_holds_paise);

      if (estHammerPaise > availableCreditPaise) {
        throw new AppError(
          'CONFLICT',
          `Bid exceeds available buyer trading limit for #${buyer.paddle_no} ${buyer.buyer_name}`,
          409
        );
      }

      const { state, bid } = recordTenantFloorBid({
        tenantId,
        lotId: lot.lot_id,
        buyerId: buyer.buyer_id,
        paddleNo: buyer.paddle_no,
        buyerName: buyer.buyer_name,
        boxesRequested: ctx.body.boxesRequested,
        pricePerKgPaise: pricePerKgPaise.toString(),
        submittedByName: ctx.auth!.fullName,
      });

      const rupeesPerKg = (Number(pricePerKgPaise) / 100).toFixed(0);
      publishHarbourRealtimeEvent({
        tenantId,
        type: 'REMOTE_BID_RECEIVED',
        targetId: lot.lot_id,
        actorName: `#${buyer.paddle_no} ${buyer.buyer_name}`,
        summary: `Live bid ₹${rupeesPerKg}/kg (${ctx.body.boxesRequested} boxes) on ${lot.lot_code}`,
      });

      return {
        status: 201,
        body: { bid, floor: state },
      };
    },
  }),

  route({
    method: 'POST',
    path: '/api/v1/lots/:lotId/allocate',
    roles: ['LICENSED_AUCTIONEER', 'HARBOUR_ADMIN'],
    summary:
      'Execute atomic statutory lot sale allocation and 5% split journal (§7)',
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
        clearTenantFloorBidsForLot(ctx.auth!.tenantId, ctx.params.lotId);
        const soldBoxes = ctx.body.boxesAllocated ?? ctx.body.boxesRequested ?? 1;
        publishHarbourRealtimeEvent({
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
