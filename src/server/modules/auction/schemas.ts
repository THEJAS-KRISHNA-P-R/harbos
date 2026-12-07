import { z } from 'zod';
import { KeysetQuerySchema } from '@server/platform/pagination.ts';

export const ListAllocationsQuerySchema = KeysetQuerySchema.extend({
  buyerId: z.string().min(1).optional(),
  lotId: z.string().min(1).optional(),
  sessionId: z.string().min(1).optional(),
});

export const AllocateLotParamsSchema = z.object({
  lotId: z.string().min(1),
});

export const FloorBidParamsSchema = z.object({
  bidId: z.string().min(1),
});

export const SessionIdParamsSchema = z.object({
  sessionId: z.string().min(1),
});

const AuctionModeInputSchema = z
  .enum([
    'PHYSICAL_SHOUT',
    'DUTCH_CLOCK',
    'DUTCH_IDEAL',
    'HYBRID_REMOTE',
    'COOP_PROCUREMENT',
    'HMS_DIRECT_TAKEOVER',
  ])
  .transform((val) => (val === 'DUTCH_IDEAL' ? 'DUTCH_CLOCK' : val));

export const AllocateSaleBodySchema = z
  .object({
    sessionId: z.string().min(1),
    auctionMode: AuctionModeInputSchema,
    auctioneerLicenceId: z.string().min(1),
    buyerId: z.string().min(1),
    boxesAllocated: z.number().int().positive().optional(),
    boxesRequested: z.number().int().positive().optional(),
    pricePerKgPaise: z.union([
      z.number().int().positive(),
      z.string().regex(/^[1-9]\d*$/),
    ]),
    fencingToken: z.number().int().nonnegative(),
    governmentPermissionRef: z.string().optional(),
    idempotencyKey: z.string().optional(),
  })
  .refine(
    (data) =>
      (typeof data.boxesAllocated === 'number' && data.boxesAllocated > 0) ||
      (typeof data.boxesRequested === 'number' && data.boxesRequested > 0),
    {
      message: 'boxesAllocated (or boxesRequested) must be a positive integer',
      path: ['boxesAllocated'],
    }
  );

export const SetActiveFloorLotBodySchema = z.object({
  lotId: z.string().min(1).nullable(),
  auctionMode: AuctionModeInputSchema.default('PHYSICAL_SHOUT'),
  dutchStartPricePaise: z.string().regex(/^[1-9]\d*$/).nullable().optional(),
  dutchStepPaise: z.string().regex(/^[1-9]\d*$/).nullable().optional(),
  dutchIntervalSec: z.number().int().min(1).max(30).optional(),
});

export const PlaceFloorBidBodySchema = z.object({
  lotId: z.string().min(1),
  buyerId: z.string().min(1),
  boxesRequested: z.number().int().positive(),
  pricePerKgPaise: z.union([
    z.number().int().positive(),
    z.string().regex(/^[1-9]\d*$/),
  ]),
});

export const AcquireSessionLeaseBodySchema = z.object({
  deviceId: z.string().min(2).max(120),
  leaseTtlSec: z.number().int().min(15).max(300).default(90),
  forceTakeover: z.boolean().default(false),
});

export const CloseSessionBodySchema = z.object({
  reason: z.string().max(400).optional(),
  releaseOpenFloorHolds: z.boolean().default(true),
});
