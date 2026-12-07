import { useCallback, useEffect, useState } from 'react';
import { apiRequest } from '@web/lib/api.ts';
import type { AuctionMode } from '@shared/ids.ts';

export interface LiveFloorBidView {
  readonly bidId: string;
  readonly lotId: string;
  readonly buyerId: string;
  readonly paddleNo: number;
  readonly buyerName: string;
  readonly boxesRequested: number;
  readonly pricePerKgPaise: string;
  readonly holdPaise?: string;
  readonly status?: 'ACTIVE' | 'OUTBID' | 'WON' | 'RELEASED' | 'CANCELLED';
  readonly submittedByName: string;
  readonly createdAtIso: string;
}

export interface SessionLeaseResponse {
  readonly sessionId: string;
  readonly action: 'RENEWED' | 'ELECTED' | 'TAKEOVER';
  readonly leaderDeviceId: string;
  readonly previousLeaderDeviceId: string | null;
  readonly fencingToken: number;
  readonly leaseExpiresAt: string;
}

export interface SessionCloseResponse {
  readonly sessionId: string;
  readonly status: string;
  readonly fencingToken: number;
  readonly closedAt: string;
  readonly releasedHolds: {
    readonly releasedBids: number;
    readonly releasedHoldPaise: string;
  };
  readonly summary: {
    readonly allocationCount: number;
    readonly grossHammerPaise: string;
    readonly fishermanNetPaise: string;
    readonly totalGramsCleared: string;
  };
}

export interface LiveAuctionFloorView {
  readonly tenantId: string;
  readonly activeLotId: string | null;
  readonly auctionMode: AuctionMode;
  readonly dutchStartPricePaise: string | null;
  readonly dutchStepPaise: string | null;
  readonly dutchIntervalSec: number;
  readonly dutchStartedAtIso: string | null;
  readonly bids: ReadonlyArray<LiveFloorBidView>;
  readonly updatedAtIso: string;
}

export function useAuctionFloor(params: {
  readonly token: string;
  readonly realtimeTick?: number;
}) {
  const { token, realtimeTick = 0 } = params;
  const [floor, setFloor] = useState<LiveAuctionFloorView | null>(null);
  const [loading, setLoading] = useState(false);

  const refreshFloor = useCallback(async (): Promise<LiveAuctionFloorView | null> => {
    if (!token) return null;
    setLoading(true);
    try {
      const next = await apiRequest<LiveAuctionFloorView>('/api/v1/auction/floor', {
        method: 'GET',
        token,
      });
      setFloor(next);
      return next;
    } catch {
      return null;
    } finally {
      setLoading(false);
    }
  }, [token]);

  useEffect(() => {
    void refreshFloor();
  }, [refreshFloor, realtimeTick]);

  const broadcastActiveLot = useCallback(
    async (input: {
      lotId: string | null;
      auctionMode: AuctionMode;
      dutchStartPricePaise?: string | null;
      dutchStepPaise?: string | null;
      dutchIntervalSec?: number;
    }): Promise<LiveAuctionFloorView> => {
      const next = await apiRequest<LiveAuctionFloorView>('/api/v1/auction/floor/active-lot', {
        method: 'POST',
        token,
        body: input,
      });
      setFloor(next);
      return next;
    },
    [token]
  );

  const placeLiveBid = useCallback(
    async (input: {
      lotId: string;
      buyerId: string;
      boxesRequested: number;
      pricePerKgPaise: string;
    }): Promise<{ bid: LiveFloorBidView; floor: LiveAuctionFloorView }> => {
      const res = await apiRequest<{ bid: LiveFloorBidView; floor: LiveAuctionFloorView }>(
        '/api/v1/auction/floor/bid',
        {
          method: 'POST',
          token,
          body: input,
        }
      );
      setFloor(res.floor);
      return res;
    },
    [token]
  );

  const cancelLiveBid = useCallback(
    async (bidId: string): Promise<{
      bidId: string;
      releasedHoldPaise: string;
      buyerActiveHoldsPaise: string;
      status: string;
    }> => {
      const res = await apiRequest<{
        bidId: string;
        releasedHoldPaise: string;
        buyerActiveHoldsPaise: string;
        status: string;
      }>(`/api/v1/auction/floor/bids/${encodeURIComponent(bidId)}`, {
        method: 'DELETE',
        token,
      });
      await refreshFloor();
      return res;
    },
    [token, refreshFloor]
  );

  const electSessionLease = useCallback(
    async (
      sessionId: string,
      input: { deviceId: string; leaseTtlSec?: number; forceTakeover?: boolean }
    ): Promise<SessionLeaseResponse> => {
      return apiRequest<SessionLeaseResponse>(
        `/api/v1/auction/sessions/${encodeURIComponent(sessionId)}/lease`,
        {
          method: 'POST',
          token,
          body: {
            deviceId: input.deviceId,
            leaseTtlSec: input.leaseTtlSec ?? 120,
            forceTakeover: input.forceTakeover ?? false,
          },
        }
      );
    },
    [token]
  );

  const closeAuctionSession = useCallback(
    async (
      sessionId: string,
      input?: { reason?: string; releaseOpenFloorHolds?: boolean }
    ): Promise<SessionCloseResponse> => {
      const res = await apiRequest<SessionCloseResponse>(
        `/api/v1/auction/sessions/${encodeURIComponent(sessionId)}/close`,
        {
          method: 'POST',
          token,
          body: {
            reason: input?.reason ?? 'Auction pit clearing completed',
            releaseOpenFloorHolds: input?.releaseOpenFloorHolds ?? true,
          },
        }
      );
      await refreshFloor();
      return res;
    },
    [token, refreshFloor]
  );

  return {
    floor,
    loading,
    refreshFloor,
    broadcastActiveLot,
    placeLiveBid,
    cancelLiveBid,
    electSessionLease,
    closeAuctionSession,
  };
}
