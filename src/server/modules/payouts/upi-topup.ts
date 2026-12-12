import crypto from 'node:crypto';
import { auditInTx, withTenant, type DbPort } from '@server/ports/db.ts';
import { config } from '@server/config.ts';
import { AppError } from '@server/platform/errors.ts';
import {
  computeCanonicalRequestHash,
  executeWithDbIdempotency,
} from '@server/platform/idempotency.ts';
import {
  invalidateLedgerAuditSqlLruCache,
  postJournalInTx,
} from '@server/modules/ledger/index.ts';
import { publishHarbourRealtimeEvent } from '@server/modules/realtime/index.ts';
import {
  applyBuyerEscrowTopupInTx,
  findVesselForTripInTx,
  insertTripSettlementInTx,
  listTripSettlementsForTenant,
  lockBuyerForTopupInTx,
  resolveOrCreateBankClearingAccountInPayoutsTx,
  type PersistedTripSettlementRow,
} from './repo.ts';

export interface UpiEscrowTopupPayload {
  readonly eventId: string;
  readonly tenantId: string;
  readonly buyerId: string;
  readonly amountPaise: string;
  readonly npciUtr: string;
  readonly payerVpa: string;
  readonly timestampSec: number;
}

export function signUpiTopupWebhookPayload(
  payload: UpiEscrowTopupPayload,
  secret: string
): { signatureHeader: string; timestampHeader: string } {
  const timestampHeader = String(payload.timestampSec);
  const canonical = JSON.stringify({
    eventId: payload.eventId,
    tenantId: payload.tenantId,
    buyerId: payload.buyerId,
    amountPaise: payload.amountPaise,
    npciUtr: payload.npciUtr,
    payerVpa: payload.payerVpa,
    timestampSec: payload.timestampSec,
  });
  const mac = crypto
    .createHmac('sha256', secret)
    .update(`${timestampHeader}.${canonical}`)
    .digest('hex');
  return {
    signatureHeader: `v1=${mac}`,
    timestampHeader,
  };
}

export function verifyUpiTopupWebhookSignature(params: {
  payload: UpiEscrowTopupPayload;
  signatureHeader: string;
  timestampHeader: string;
  secret: string;
  nowSec?: number;
  maxSkewSec?: number;
}): { valid: boolean; reason: string } {
  const sig = params.signatureHeader.trim();
  const tsRaw = params.timestampHeader.trim();
  if (!sig.startsWith('v1=') || !tsRaw) {
    return { valid: false, reason: 'Missing v1 webhook signature or timestamp header' };
  }
  const tsNum = Number(tsRaw);
  const nowSec = params.nowSec ?? Math.floor(Date.now() / 1000);
  const maxSkew = params.maxSkewSec ?? 300;
  if (!Number.isFinite(tsNum) || Math.abs(nowSec - tsNum) > maxSkew) {
    return { valid: false, reason: 'Webhook timestamp outside permitted replay window' };
  }
  if (tsNum !== params.payload.timestampSec) {
    return { valid: false, reason: 'Webhook header timestamp does not match payload timestampSec' };
  }

  const expected = signUpiTopupWebhookPayload(params.payload, params.secret).signatureHeader;
  const sigBuf = Buffer.from(sig, 'utf8');
  const expBuf = Buffer.from(expected, 'utf8');
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return { valid: false, reason: 'Invalid HMAC-SHA256 webhook signature' };
  }
  return { valid: true, reason: 'OK' };
}

/**
 * Processes an NPCI / Nodal Bank signed UPI escrow auto-topup webhook:
 * - Verifies HMAC-SHA256 + timestamp replay window
 * - Enforces tenant-scoped DB idempotency
 * - Settles buyer unsettled payables first, crediting any surplus to escrow_balance_paise
 * - Posts a balanced double-entry journal (Dr Bank Clearing, Cr Buyer Receivable/Escrow)
 * - Broadcasts live BUYER_RECEIPT SSE event
 */
export async function handleUpiEscrowTopupWebhook(
  db: DbPort,
  params: {
    payload: UpiEscrowTopupPayload;
    signatureHeader: string;
    timestampHeader: string;
    idempotencyKeyHeader?: string | undefined;
  }
) {
  const amountPaise = BigInt(params.payload.amountPaise);
  if (amountPaise <= 0n) {
    throw new AppError('VALIDATION_ERROR', 'UPI top-up amountPaise must be > 0', 400);
  }

  const verification = verifyUpiTopupWebhookSignature({
    payload: params.payload,
    signatureHeader: params.signatureHeader,
    timestampHeader: params.timestampHeader,
    secret: config.PAYMENTS_WEBHOOK_SECRET,
  });
  if (!verification.valid) {
    throw new AppError('WEBHOOK_SIGNATURE_INVALID', verification.reason, 401);
  }

  const tenantId = params.payload.tenantId.trim();
  const idempotencyKey = (
    params.idempotencyKeyHeader || `UPI:${tenantId}:${params.payload.eventId}`
  ).trim();
  const requestHash = computeCanonicalRequestHash(params.payload);

  const out = await withTenant(db, tenantId, async (tenantTx) => {
    const idemRes = await executeWithDbIdempotency<Record<string, unknown>>(
      tenantTx,
      {
        tenantId,
        scope: 'UPI_ESCROW_TOPUP',
        key: idempotencyKey,
        requestHash,
      },
      async () => {
        const buyer = await lockBuyerForTopupInTx(tenantTx, tenantId, params.payload.buyerId);
        if (!buyer) {
          throw new AppError('NOT_FOUND', `Buyer ${params.payload.buyerId} not found`, 404);
        }

        const currentUnsettled = BigInt(buyer.unsettled_payables_paise);
        const currentEscrow = BigInt(buyer.escrow_balance_paise);
        const appliedToUnsettled =
          amountPaise >= currentUnsettled ? currentUnsettled : amountPaise;
        const surplusToEscrow = amountPaise - appliedToUnsettled;

        const nextUnsettled = currentUnsettled - appliedToUnsettled;
        const nextEscrow = currentEscrow + surplusToEscrow;

        const bankAccountId = await resolveOrCreateBankClearingAccountInPayoutsTx(
          tenantTx,
          tenantId
        );
        const receiptId = `UPI-${crypto.randomUUID()}`;
        const journalId = `JRN-${receiptId}`;
        const nowIso = new Date().toISOString();

        await postJournalInTx(tenantTx, {
          tenantId,
          journalId,
          referenceType: 'BUYER_RECEIPT',
          referenceId: receiptId,
          description: `NPCI UPI auto-topup ${params.payload.npciUtr} from ${params.payload.payerVpa} for buyer #${buyer.paddle_no}`,
          entries: [
            { accountId: bankAccountId, direction: 'D', amountPaise },
            { accountId: buyer.receivable_account_id, direction: 'C', amountPaise },
          ],
          createdAtIso: nowIso,
        });

        await applyBuyerEscrowTopupInTx(tenantTx, {
          tenantId,
          buyerId: buyer.buyer_id,
          newEscrowBalancePaise: nextEscrow.toString(),
          newUnsettledPayablesPaise: nextUnsettled.toString(),
          receiptId,
          amountPaise: amountPaise.toString(),
          referenceNo: params.payload.npciUtr,
          idempotencyKey,
          journalId,
          actorUserId: 'SYSTEM-UPI-WEBHOOK',
          nowIso,
        });

        await auditInTx(tenantTx, {
          tenantId,
          actorUserId: 'SYSTEM-UPI-WEBHOOK',
          actorRole: 'ACCOUNTANT',
          actionCode: 'BUYER_UPI_ESCROW_TOPUP',
          targetType: 'BUYER_RECEIPT',
          targetId: receiptId,
          details: {
            eventId: params.payload.eventId,
            buyerId: buyer.buyer_id,
            npciUtr: params.payload.npciUtr,
            payerVpa: params.payload.payerVpa,
            amountPaise: amountPaise.toString(),
            appliedToUnsettledPaise: appliedToUnsettled.toString(),
            creditedToEscrowPaise: surplusToEscrow.toString(),
            newEscrowBalancePaise: nextEscrow.toString(),
            newUnsettledPayablesPaise: nextUnsettled.toString(),
            journalId,
          },
        });

        invalidateLedgerAuditSqlLruCache(tenantId);

        return {
          status: 201,
          body: {
            webhookStatus: 'VERIFIED_AND_CREDITED',
            idempotentReplay: false,
            eventId: params.payload.eventId,
            receiptId,
            journalId,
            buyerId: buyer.buyer_id,
            paddleNo: buyer.paddle_no,
            amountPaise: amountPaise.toString(),
            appliedToUnsettledPaise: appliedToUnsettled.toString(),
            creditedToEscrowPaise: surplusToEscrow.toString(),
            newEscrowBalancePaise: nextEscrow.toString(),
            newUnsettledPayablesPaise: nextUnsettled.toString(),
          },
        };
      }
    );

    if (idemRes.replayed) {
      return {
        status: 200,
        body: {
          ...idemRes.body,
          idempotentReplay: true,
        },
      };
    }

    return idemRes;
  });

  if (out.status === 201) {
    const outBody = out.body as Record<string, unknown>;
    publishHarbourRealtimeEvent({
      db,
      tenantId,
      type: 'BUYER_RECEIPT',
      targetId: String(outBody.receiptId ?? params.payload.buyerId),
      actorName: `NPCI UPI (${params.payload.payerVpa})`,
      summary: `UPI auto-topup credited for buyer ${params.payload.buyerId} (${params.payload.npciUtr})`,
    });
  }

  return out;
}

export async function recordTripSettlement(
  db: DbPort,
  params: {
    tenantId: string;
    actorUserId: string;
    actorRole: string;
    actorEntityRefId?: string | null | undefined;
    vesselId: string;
    tripDate: string;
    netProceedsPaise: bigint;
    dieselPaise: bigint;
    icePaise: bigint;
    harbourFeesPaise: bigint;
    provisionsPaise: bigint;
    boatSharePct: number;
    crewCount: number;
    notes?: string | undefined;
  }
): Promise<PersistedTripSettlementRow> {
  return db.transaction(async (tx) => {
    const vessel = await findVesselForTripInTx(tx, params.tenantId, params.vesselId);
    if (!vessel) {
      throw new AppError('NOT_FOUND', `Vessel ${params.vesselId} not found for this harbour`, 404);
    }
    if (
      params.actorRole === 'FISHERMAN_BOAT_OWNER' &&
      params.actorEntityRefId &&
      params.actorEntityRefId !== vessel.owner_fisherman_id
    ) {
      throw new AppError('FORBIDDEN', 'Vessel owners may only record trip settlements for their own vessel', 403);
    }

    const totalExpenses =
      params.dieselPaise +
      params.icePaise +
      params.harbourFeesPaise +
      params.provisionsPaise;
    const distributable = params.netProceedsPaise - totalExpenses;
    let boatOwnerNet = 0n;
    let crewPool = 0n;
    let perCrewShare = 0n;

    if (distributable > 0n) {
      const clampedBoatPct = BigInt(Math.max(0, Math.min(100, Math.round(params.boatSharePct))));
      const baseBoatShare = (distributable * clampedBoatPct) / 100n;
      const rawCrewPool = distributable - baseBoatShare;
      const crewBig = BigInt(Math.max(1, params.crewCount));
      perCrewShare = rawCrewPool / crewBig;
      crewPool = perCrewShare * crewBig;
      boatOwnerNet = distributable - crewPool;
    }

    const nowIso = new Date().toISOString();
    const tripSettlementId = `TRP-${crypto.randomUUID().slice(0, 12).toUpperCase()}`;

    const persisted = await insertTripSettlementInTx(tx, {
      trip_settlement_id: tripSettlementId,
      tenant_id: params.tenantId,
      vessel_id: vessel.vessel_id,
      fisherman_id: vessel.owner_fisherman_id,
      trip_date: params.tripDate,
      net_proceeds_paise: params.netProceedsPaise.toString(),
      diesel_paise: params.dieselPaise.toString(),
      ice_paise: params.icePaise.toString(),
      harbour_fees_paise: params.harbourFeesPaise.toString(),
      provisions_paise: params.provisionsPaise.toString(),
      total_expenses_paise: totalExpenses.toString(),
      boat_share_pct: Math.max(0, Math.min(100, Math.round(params.boatSharePct))),
      crew_count: Math.max(1, Math.min(60, Math.round(params.crewCount))),
      boat_owner_net_paise: boatOwnerNet.toString(),
      crew_pool_paise: crewPool.toString(),
      per_crew_share_paise: perCrewShare.toString(),
      notes: params.notes?.trim() || null,
      recorded_by_user_id: params.actorUserId,
      created_at: nowIso,
    });

    await auditInTx(tx, {
      tenantId: params.tenantId,
      actorUserId: params.actorUserId,
      actorRole: params.actorRole,
      actionCode: 'TRIP_SETTLEMENT_RECORDED',
      targetType: 'TRIP_SETTLEMENT',
      targetId: tripSettlementId,
      details: {
        vesselId: vessel.vessel_id,
        fishermanId: vessel.owner_fisherman_id,
        netProceedsPaise: persisted.net_proceeds_paise,
        totalExpensesPaise: persisted.total_expenses_paise,
        crewCount: persisted.crew_count,
        perCrewSharePaise: persisted.per_crew_share_paise,
      },
    });

    return persisted;
  });
}

export async function listTripSettlements(
  db: DbPort,
  params: {
    tenantId: string;
    actorRole: string;
    actorEntityRefId?: string | null | undefined;
  }
): Promise<ReadonlyArray<PersistedTripSettlementRow>> {
  const fishermanScope =
    params.actorRole === 'FISHERMAN_BOAT_OWNER' && params.actorEntityRefId
      ? params.actorEntityRefId
      : undefined;
  return listTripSettlementsForTenant(db, params.tenantId, fishermanScope);
}
