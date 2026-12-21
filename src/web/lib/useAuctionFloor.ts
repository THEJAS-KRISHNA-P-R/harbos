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
  readonly floorId?: string | null;
  readonly action: 'ACQUIRED' | 'RENEWED' | 'ELECTED' | 'TAKEOVER';
  readonly leaderDeviceId: string;
  readonly previousLeaderDeviceId?: string | null;
  readonly fencingToken: number;
  readonly leaseExpiresAt: string;
  readonly heartbeatSec?: number;
}

export interface SessionCloseResponse {
  readonly sessionId: string;
  readonly floorId?: string | null;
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
  readonly unsoldSummary?: {
    readonly policy: 'CARRY_OVER' | 'RETURN_TO_FISHER';
    readonly unsoldLotsCount: number;
    readonly unsoldBoxesTotal: number;
    readonly unsoldGramsTotal: string;
  };
}

export interface LiveAuctionFloorView {
  readonly tenantId: string;
  readonly floorId?: string;
  readonly floorCode?: string;
  readonly floorNameEn?: string;
  readonly floorNameMl?: string;
  readonly activeLotId: string | null;
  readonly auctionMode: AuctionMode;
  readonly minBidIncrementPaise?: string;
  readonly dutchStartPricePaise: string | null;
  readonly dutchFloorPricePaise?: string | null;
  readonly dutchStepPaise: string | null;
  readonly dutchIntervalSec: number;
  readonly dutchStartedAtIso: string | null;
  readonly dutchStoppedAtIso?: string | null;
  readonly dutchWinnerBidId?: string | null;
  readonly currentDutchPricePaise?: string | null;
  readonly dutchReachedFloor?: boolean;
  readonly openSessionId?: string | null;
  readonly serverTimeIso?: string;
  readonly bids: ReadonlyArray<LiveFloorBidView>;
  readonly updatedAtIso: string;
}

export interface DutchStopResponse {
  readonly winningBid: LiveFloorBidView;
  readonly serverComputedPricePaise: string;
  readonly elapsedTicks: number;
  readonly reachedFloor: boolean;
  readonly floorWarningTriggered: boolean;
  readonly buyerActiveHoldsPaise: string;
  readonly floor: LiveAuctionFloorView;
  readonly serverTimeIso: string;
}

export function useAuctionFloor(params: {
  readonly token: string;
  readonly floorId?: string | null;
  readonly realtimeTick?: number;
}) {
  const { token, floorId = null, realtimeTick = 0 } = params;
  const [floors, setFloors] = useState<ReadonlyArray<LiveAuctionFloorView>>([]);
  const [floor, setFloor] = useState<LiveAuctionFloorView | null>(null);
  const [serverTimeOffsetMs, setServerTimeOffsetMs] = useState<number>(0);
  const [loading, setLoading] = useState(false);

  const syncServerClockOffset = useCallback((serverTimeIso?: string) => {
    if (!serverTimeIso) return;
    const parsed = Date.parse(serverTimeIso);
    if (!Number.isNaN(parsed)) {
      setServerTimeOffsetMs(parsed - Date.now());
    }
  }, []);

  const refreshFloor = useCallback(async (): Promise<LiveAuctionFloorView | null> => {
    if (!token) return null;
    setLoading(true);
    try {
      const floorUrl = floorId
        ? `/api/v1/auction/floor?floorId=${encodeURIComponent(floorId)}`
        : '/api/v1/auction/floor';
      const [next, floorsList] = await Promise.all([
        apiRequest<LiveAuctionFloorView>(floorUrl, { method: 'GET', token }),
        apiRequest<{ floors: ReadonlyArray<LiveAuctionFloorView>; serverTimeIso: string }>(
          '/api/v1/auction/floors',
          { method: 'GET', token }
        ).catch(() => null),
      ]);
      setFloor(next);
      syncServerClockOffset(next.serverTimeIso ?? floorsList?.serverTimeIso);
      if (floorsList?.floors) {
        setFloors(floorsList.floors);
      }
      return next;
    } catch {
      return null;
    } finally {
      setLoading(false);
    }
  }, [token, floorId, syncServerClockOffset]);

  useEffect(() => {
    void refreshFloor();
  }, [refreshFloor, realtimeTick]);

  const broadcastActiveLot = useCallback(
    async (input: {
      floorId?: string | null;
      lotId: string | null;
      auctionMode: AuctionMode;
      dutchStartPricePaise?: string | null;
      dutchFloorPricePaise?: string | null;
      dutchStepPaise?: string | null;
      dutchIntervalSec?: number;
    }): Promise<LiveAuctionFloorView> => {
      const next = await apiRequest<LiveAuctionFloorView>('/api/v1/auction/floor/active-lot', {
        method: 'POST',
        token,
        body: {
          ...input,
          floorId: input.floorId ?? floorId ?? undefined,
        },
      });
      setFloor(next);
      syncServerClockOffset(next.serverTimeIso);
      return next;
    },
    [token, floorId, syncServerClockOffset]
  );

  const startDutchClock = useCallback(
    async (input: {
      floorId?: string | null;
      lotId: string;
      startPricePaise: string;
      stepPaise?: string;
      intervalSec?: number;
      floorPricePaise?: string | null;
    }): Promise<LiveAuctionFloorView> => {
      const next = await apiRequest<LiveAuctionFloorView>('/api/v1/auction/floor/dutch/start', {
        method: 'POST',
        token,
        body: {
          ...input,
          floorId: input.floorId ?? floorId ?? undefined,
        },
      });
      setFloor(next);
      syncServerClockOffset(next.serverTimeIso);
      return next;
    },
    [token, floorId, syncServerClockOffset]
  );

  const stopDutchClock = useCallback(
    async (input: {
      floorId?: string | null;
      lotId?: string;
      buyerId: string;
      boxesRequested: number;
    }): Promise<DutchStopResponse> => {
      const res = await apiRequest<DutchStopResponse>('/api/v1/auction/floor/dutch/stop', {
        method: 'POST',
        token,
        body: {
          floorId: input.floorId ?? floorId ?? undefined,
          lotId: input.lotId,
          buyerId: input.buyerId,
          boxesRequested: input.boxesRequested,
        },
      });
      setFloor(res.floor);
      syncServerClockOffset(res.serverTimeIso);
      return res;
    },
    [token, floorId, syncServerClockOffset]
  );

  const placeLiveBid = useCallback(
    async (input: {
      floorId?: string | null;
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
          body: {
            ...input,
            floorId: input.floorId ?? floorId ?? undefined,
          },
        }
      );
      setFloor(res.floor);
      syncServerClockOffset(res.floor.serverTimeIso);
      return res;
    },
    [token, floorId, syncServerClockOffset]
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
      input: {
        deviceId: string;
        leaseTtlSec?: number;
        expectedToken?: number;
        forceTakeover?: boolean;
      }
    ): Promise<SessionLeaseResponse> => {
      return apiRequest<SessionLeaseResponse>(
        `/api/v1/auction/sessions/${encodeURIComponent(sessionId)}/lease`,
        {
          method: 'POST',
          token,
          body: {
            deviceId: input.deviceId,
            leaseTtlSec: input.leaseTtlSec ?? 90,
            ...(input.expectedToken && input.expectedToken > 0
              ? { expectedToken: input.expectedToken }
              : {}),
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
      input?: {
        reason?: string;
        releaseOpenFloorHolds?: boolean;
        unsoldPolicy?: 'CARRY_OVER' | 'RETURN_TO_FISHER';
      }
    ): Promise<SessionCloseResponse> => {
      const res = await apiRequest<SessionCloseResponse>(
        `/api/v1/auction/sessions/${encodeURIComponent(sessionId)}/close`,
        {
          method: 'POST',
          token,
          body: {
            reason: input?.reason ?? 'Auction pit clearing completed',
            releaseOpenFloorHolds: input?.releaseOpenFloorHolds ?? true,
            ...(input?.unsoldPolicy ? { unsoldPolicy: input.unsoldPolicy } : {}),
          },
        }
      );
      await refreshFloor();
      return res;
    },
    [token, refreshFloor]
  );

  return {
    floors,
    floor,
    serverTimeOffsetMs,
    loading,
    refreshFloor,
    broadcastActiveLot,
    startDutchClock,
    stopDutchClock,
    placeLiveBid,
    cancelLiveBid,
    electSessionLease,
    closeAuctionSession,
  };
}
