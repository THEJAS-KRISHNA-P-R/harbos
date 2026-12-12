import { z } from 'zod';
import { KeysetQuerySchema } from '@server/platform/pagination.ts';

export const ListAllocationsQuerySchema = KeysetQuerySchema.extend({
  buyerId: z.string().min(1).optional(),
  fishermanId: z.string().min(1).optional(),
  lotId: z.string().min(1).optional(),
  sessionId: z.string().min(1).optional(),
});

export const FloorQuerySchema = z.object({
  floorId: z.string().min(1).optional(),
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

export const CreateAuctionFloorBodySchema = z.object({
  floorCode: z.string().min(2).max(24),
  nameEn: z.string().min(2).max(120),
  nameMl: z.string().max(120).optional(),
  auctionMode: AuctionModeInputSchema.default('PHYSICAL_SHOUT'),
  minBidIncrementPaise: z
    .union([z.number().int().positive(), z.string().regex(/^[1-9]\d*$/)])
    .optional()
    .default(1000),
});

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
    overrideReason: z.string().trim().min(5).max(400).optional(),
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
  floorId: z.string().min(1).optional(),
  lotId: z.string().min(1).nullable(),
  auctionMode: AuctionModeInputSchema.default('PHYSICAL_SHOUT'),
  minBidIncrementPaise: z
    .union([z.number().int().positive(), z.string().regex(/^[1-9]\d*$/)])
    .optional(),
  dutchStartPricePaise: z.string().regex(/^[1-9]\d*$/).nullable().optional(),
  dutchFloorPricePaise: z.string().regex(/^[1-9]\d*$/).nullable().optional(),
  dutchStepPaise: z.string().regex(/^[1-9]\d*$/).nullable().optional(),
  dutchIntervalSec: z.number().int().min(1).max(60).optional(),
});

export const PlaceFloorBidBodySchema = z.object({
  floorId: z.string().min(1).optional(),
  lotId: z.string().min(1),
  buyerId: z.string().min(1),
  boxesRequested: z.number().int().positive(),
  pricePerKgPaise: z.union([
    z.number().int().positive(),
    z.string().regex(/^[1-9]\d*$/),
  ]),
});

export const StartDutchClockBodySchema = z.object({
  floorId: z.string().min(1).optional(),
  lotId: z.string().min(1),
  startPricePaise: z.union([
    z.number().int().positive(),
    z.string().regex(/^[1-9]\d*$/),
  ]),
  stepPaise: z
    .union([z.number().int().positive(), z.string().regex(/^[1-9]\d*$/)])
    .optional()
    .default(1000),
  intervalSec: z.number().int().min(1).max(60).optional().default(3),
  floorPricePaise: z
    .union([z.number().int().positive(), z.string().regex(/^[1-9]\d*$/)])
    .nullable()
    .optional(),
});

// Intentionally does NOT accept any client-supplied price — server computes authoritative Dutch price at receipt time
export const StopDutchClockBodySchema = z.object({
  floorId: z.string().min(1).optional(),
  lotId: z.string().min(1).optional(),
  buyerId: z.string().min(1),
  boxesRequested: z.number().int().positive().default(1),
});

export const AcquireSessionLeaseBodySchema = z.object({
  deviceId: z.string().min(2).max(120),
  leaseTtlSec: z.number().int().min(15).max(300).default(90),
  forceTakeover: z.boolean().default(false),
});

export const CloseSessionBodySchema = z.object({
  reason: z.string().max(400).optional(),
  releaseOpenFloorHolds: z.boolean().default(true),
  unsoldPolicy: z.enum(['CARRY_OVER', 'RETURN_TO_FISHER']).optional(),
});
