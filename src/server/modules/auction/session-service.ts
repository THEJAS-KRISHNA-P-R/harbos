import { auditInTx, type DbPort } from '@server/ports/db.ts';
import { AppError } from '@server/platform/errors.ts';
import type { AuthSessionClaims } from '@server/platform/auth.ts';
import {
  closeAuctionSessionInTx,
  fetchSessionClearingSummaryInTx,
  lockAuctionSessionForLeaseInTx,
  updateAuctionSessionLeaseInTx,
} from './repo.ts';
import {
  fetchTenantUnsoldPolicyInTx,
  markUnsoldLotsOnSessionCloseInTx,
  releaseActiveFloorHoldsByFloorInTx,
  type UnsoldLotPolicy,
} from '@server/modules/floors/index.ts';

export async function acquireOrRenewSessionLeaderLease(
  db: DbPort,
  claims: AuthSessionClaims,
  sessionId: string,
  input: {
    deviceId: string;
    leaseTtlSec: number;
    forceTakeover: boolean;
  }
): Promise<{
  sessionId: string;
  floorId: string | null;
  action: 'RENEWED' | 'ELECTED' | 'TAKEOVER';
  leaderDeviceId: string;
  previousLeaderDeviceId: string | null;
  fencingToken: number;
  leaseExpiresAt: string;
}> {
  const tenantId = claims.tenantId;
  const nowMs = Date.now();
  const leaseExpiresAtIso = new Date(nowMs + input.leaseTtlSec * 1000).toISOString();

  return db.transaction(async (tx) => {
    const session = await lockAuctionSessionForLeaseInTx(tx, tenantId, sessionId);
    if (!session) {
      throw new AppError('NOT_FOUND', `Auction session ${sessionId} not found`, 404);
    }
    if (session.status !== 'OPEN') {
      throw new AppError(
        'CONFLICT',
        `Auction session ${sessionId} is ${session.status} and cannot elect a leader`,
        409
      );
    }

    const leaseActive =
      Boolean(session.lease_expires_at) &&
      new Date(session.lease_expires_at!).getTime() > nowMs;
    const sameDevice = session.leader_device_id === input.deviceId;

    if (leaseActive && !sameDevice && !input.forceTakeover) {
      throw new AppError(
        'LEASE_HELD_BY_ANOTHER_DEVICE',
        `Session ${sessionId} leader lease is held by ${session.leader_device_id} until ${session.lease_expires_at}. Pass forceTakeover=true to rotate fencing token.`,
        409
      );
    }

    const action: 'RENEWED' | 'ELECTED' | 'TAKEOVER' =
      sameDevice && leaseActive && !input.forceTakeover
        ? 'RENEWED'
        : session.leader_device_id && !sameDevice
          ? 'TAKEOVER'
          : 'ELECTED';

    const nextFencingToken =
      action === 'RENEWED' ? session.fencing_token : session.fencing_token + 1;

    const updated = await updateAuctionSessionLeaseInTx(tx, {
      tenantId,
      sessionId,
      leaderDeviceId: input.deviceId,
      fencingToken: nextFencingToken,
      leaseExpiresAtIso,
    });

    if (action !== 'RENEWED') {
      await auditInTx(tx, {
        tenantId,
        actorUserId: claims.sub,
        actorRole: claims.role,
        actionCode: 'SESSION_LEADER_ELECTED',
        targetType: 'AUCTION_SESSION',
        targetId: sessionId,
        details: {
          floorId: updated.floor_id,
          action,
          previousLeaderDeviceId: session.leader_device_id,
          leaderDeviceId: updated.leader_device_id,
          previousFencingToken: session.fencing_token,
          fencingToken: updated.fencing_token,
          leaseExpiresAt: updated.lease_expires_at,
        },
      });
    }

    return {
      sessionId: updated.session_id,
      floorId: updated.floor_id,
      action,
      leaderDeviceId: updated.leader_device_id ?? input.deviceId,
      previousLeaderDeviceId: session.leader_device_id,
      fencingToken: updated.fencing_token,
      leaseExpiresAt: updated.lease_expires_at ?? leaseExpiresAtIso,
    };
  });
}

export async function closeAuctionSession(
  db: DbPort,
  claims: AuthSessionClaims,
  sessionId: string,
  input: {
    reason?: string | undefined;
    releaseOpenFloorHolds: boolean;
    unsoldPolicy?: UnsoldLotPolicy | undefined;
  }
) {
  const tenantId = claims.tenantId;
  const closedAtIso = new Date().toISOString();

  return db.transaction(async (tx) => {
    const session = await lockAuctionSessionForLeaseInTx(tx, tenantId, sessionId);
    if (!session) {
      throw new AppError('NOT_FOUND', `Auction session ${sessionId} not found`, 404);
    }
    if (session.status === 'CLOSED') {
      throw new AppError('CONFLICT', `Auction session ${sessionId} is already CLOSED`, 409);
    }

    const closed = await closeAuctionSessionInTx(tx, tenantId, sessionId, closedAtIso);
    const releasedHolds = input.releaseOpenFloorHolds
      ? await releaseActiveFloorHoldsByFloorInTx(tx, tenantId, closed.floor_id, closedAtIso)
      : { releasedBids: 0, releasedHoldPaise: '0' };
    const summary = await fetchSessionClearingSummaryInTx(tx, tenantId, sessionId);

    const policy = input.unsoldPolicy ?? (await fetchTenantUnsoldPolicyInTx(tx, tenantId));
    const unsoldSummary = await markUnsoldLotsOnSessionCloseInTx(tx, {
      tenantId,
      floorId: closed.floor_id,
      policy,
      closedAtIso,
    });

    await auditInTx(tx, {
      tenantId,
      actorUserId: claims.sub,
      actorRole: claims.role,
      actionCode: 'AUCTION_SESSION_CLOSED',
      targetType: 'AUCTION_SESSION',
      targetId: sessionId,
      details: {
        floorId: closed.floor_id,
        reason: input.reason ?? 'End of auction session',
        fencingToken: closed.fencing_token,
        releasedBids: releasedHolds.releasedBids,
        releasedHoldPaise: releasedHolds.releasedHoldPaise,
        summary,
        unsoldSummary,
      },
    });

    return {
      sessionId: closed.session_id,
      floorId: closed.floor_id,
      status: closed.status,
      fencingToken: closed.fencing_token,
      closedAt: closedAtIso,
      releasedHolds,
      summary,
      unsoldSummary,
    };
  });
}
