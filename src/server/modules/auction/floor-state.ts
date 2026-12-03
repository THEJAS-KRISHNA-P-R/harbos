import crypto from 'node:crypto';
import type { AuctionMode } from '@shared/ids.ts';

export interface LiveFloorBid {
  readonly bidId: string;
  readonly lotId: string;
  readonly buyerId: string;
  readonly paddleNo: number;
  readonly buyerName: string;
  readonly boxesRequested: number;
  readonly pricePerKgPaise: string;
  readonly submittedByName: string;
  readonly createdAtIso: string;
}

export interface LiveAuctionFloorState {
  readonly tenantId: string;
  readonly activeLotId: string | null;
  readonly auctionMode: AuctionMode;
  readonly dutchStartPricePaise: string | null;
  readonly dutchStepPaise: string | null;
  readonly dutchIntervalSec: number;
  readonly dutchStartedAtIso: string | null;
  readonly bids: ReadonlyArray<LiveFloorBid>;
  readonly updatedAtIso: string;
}

const tenantFloorStates = new Map<string, LiveAuctionFloorState>();

export function getTenantAuctionFloorState(tenantId: string): LiveAuctionFloorState {
  const existing = tenantFloorStates.get(tenantId);
  if (existing) return existing;
  return {
    tenantId,
    activeLotId: null,
    auctionMode: 'PHYSICAL_SHOUT',
    dutchStartPricePaise: null,
    dutchStepPaise: null,
    dutchIntervalSec: 3,
    dutchStartedAtIso: null,
    bids: [],
    updatedAtIso: new Date().toISOString(),
  };
}

export function setTenantActiveFloorLot(input: {
  readonly tenantId: string;
  readonly activeLotId: string | null;
  readonly auctionMode: AuctionMode;
  readonly dutchStartPricePaise?: string | null;
  readonly dutchStepPaise?: string | null;
  readonly dutchIntervalSec?: number;
}): LiveAuctionFloorState {
  const nowIso = new Date().toISOString();
  const prev = getTenantAuctionFloorState(input.tenantId);
  const keepBids = Boolean(input.activeLotId && prev.activeLotId === input.activeLotId);

  const next: LiveAuctionFloorState = {
    tenantId: input.tenantId,
    activeLotId: input.activeLotId,
    auctionMode: input.auctionMode,
    dutchStartPricePaise:
      input.auctionMode === 'DUTCH_CLOCK' ? (input.dutchStartPricePaise ?? null) : null,
    dutchStepPaise:
      input.auctionMode === 'DUTCH_CLOCK' ? (input.dutchStepPaise ?? '1000') : null,
    dutchIntervalSec: Math.max(1, Math.min(30, input.dutchIntervalSec ?? 3)),
    dutchStartedAtIso: input.auctionMode === 'DUTCH_CLOCK' ? nowIso : null,
    bids: keepBids ? prev.bids : [],
    updatedAtIso: nowIso,
  };

  tenantFloorStates.set(input.tenantId, next);
  return next;
}

export function recordTenantFloorBid(input: {
  readonly tenantId: string;
  readonly lotId: string;
  readonly buyerId: string;
  readonly paddleNo: number;
  readonly buyerName: string;
  readonly boxesRequested: number;
  readonly pricePerKgPaise: string;
  readonly submittedByName: string;
}): { readonly state: LiveAuctionFloorState; readonly bid: LiveFloorBid } {
  const nowIso = new Date().toISOString();
  const prev = getTenantAuctionFloorState(input.tenantId);
  const bid: LiveFloorBid = {
    bidId: `BID-${crypto.randomUUID().slice(0, 8).toUpperCase()}`,
    lotId: input.lotId,
    buyerId: input.buyerId,
    paddleNo: input.paddleNo,
    buyerName: input.buyerName,
    boxesRequested: input.boxesRequested,
    pricePerKgPaise: input.pricePerKgPaise,
    submittedByName: input.submittedByName,
    createdAtIso: nowIso,
  };

  const activeLotId = prev.activeLotId ?? input.lotId;
  const relevantExisting = prev.bids.filter((b) => b.lotId === input.lotId);
  const nextBids = [bid, ...relevantExisting]
    .sort((a, b) => {
      const diff = BigInt(b.pricePerKgPaise) - BigInt(a.pricePerKgPaise);
      if (diff !== 0n) return diff > 0n ? 1 : -1;
      return b.createdAtIso.localeCompare(a.createdAtIso);
    })
    .slice(0, 12);

  const next: LiveAuctionFloorState = {
    ...prev,
    activeLotId,
    bids: nextBids,
    updatedAtIso: nowIso,
  };
  tenantFloorStates.set(input.tenantId, next);
  return { state: next, bid };
}

export function clearTenantFloorBidsForLot(tenantId: string, lotId: string): void {
  const prev = tenantFloorStates.get(tenantId);
  if (!prev) return;
  if (prev.activeLotId !== lotId && !prev.bids.some((b) => b.lotId === lotId)) return;
  tenantFloorStates.set(tenantId, {
    ...prev,
    bids: prev.bids.filter((b) => b.lotId !== lotId),
    updatedAtIso: new Date().toISOString(),
  });
}

export function resetTenantAuctionFloorState(tenantId?: string): void {
  if (tenantId) {
    tenantFloorStates.delete(tenantId);
  } else {
    tenantFloorStates.clear();
  }
}
