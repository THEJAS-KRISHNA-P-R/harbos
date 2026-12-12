import type { DbPort } from '@server/ports/db.ts';
import { AppError } from '@server/platform/errors.ts';
import type { AuthSessionClaims } from '@server/platform/auth.ts';
import {
  buildKeysetPage,
  decodeKeysetCursor,
  normalizeKeysetLimit,
} from '@server/platform/pagination.ts';
import { fetchBuyerSummaryData, fetchFisherPassbookData } from './repo.ts';

export async function getFisherPassbook(
  db: DbPort,
  claims: AuthSessionClaims,
  fishermanId: string,
  query: { cursor?: string | undefined; limit?: number | undefined }
) {
  if (
    claims.role === 'FISHERMAN_BOAT_OWNER' &&
    claims.entityRefId &&
    claims.entityRefId !== fishermanId
  ) {
    throw new AppError(
      'FORBIDDEN',
      'Fishermen may only access their own passbook.',
      403
    );
  }

  const limit = normalizeKeysetLimit(query.limit, 50, 200);
  const cursor = query.cursor ? decodeKeysetCursor(query.cursor) : null;
  const data = await fetchFisherPassbookData(db, {
    tenantId: claims.tenantId,
    fishermanId,
    cursor,
    limitPlusOne: limit + 1,
  });

  if (!data) {
    throw new AppError('NOT_FOUND', `Fisherman ${fishermanId} not found`, 404);
  }

  const allocationsPage = buildKeysetPage(
    data.allocations,
    limit,
    (r) => String(r.created_at),
    (r) => String(r.allocation_id)
  );

  return {
    fisherman: data.fisherman,
    vessels: data.vessels,
    lots: data.lots,
    allocations: allocationsPage,
    totals: {
      allocationCount: data.totals.allocation_count,
      grossHammerPaise: data.totals.gross_hammer_paise,
      fishermanNetPaise: data.totals.fisherman_net_paise,
      commissionPaise: (
        BigInt(data.totals.gross_hammer_paise) - BigInt(data.totals.fisherman_net_paise)
      ).toString(),
      bonusEscrowPaise: data.totals.bonus_escrow_paise,
      payableBalancePaise: String(data.fisherman.payable_balance_paise ?? '0'),
      bonusEscrowBalancePaise: String(data.fisherman.bonus_escrow_balance_paise ?? '0'),
    },
    payoutItems: data.payoutItems,
  };
}

export async function getBuyerSummary(
  db: DbPort,
  claims: AuthSessionClaims,
  buyerId: string,
  query: { cursor?: string | undefined; limit?: number | undefined }
) {
  if (
    claims.role === 'WHOLESALE_BUYER' &&
    claims.entityRefId &&
    claims.entityRefId !== buyerId
  ) {
    throw new AppError(
      'FORBIDDEN',
      'Buyers may only access their own purchase & dues summary.',
      403
    );
  }

  const limit = normalizeKeysetLimit(query.limit, 50, 200);
  const cursor = query.cursor ? decodeKeysetCursor(query.cursor) : null;
  const data = await fetchBuyerSummaryData(db, {
    tenantId: claims.tenantId,
    buyerId,
    cursor,
    limitPlusOne: limit + 1,
  });

  if (!data) {
    throw new AppError('NOT_FOUND', `Buyer ${buyerId} not found`, 404);
  }

  const purchasesPage = buildKeysetPage(
    data.allocations,
    limit,
    (r) => String(r.created_at),
    (r) => String(r.allocation_id)
  );

  const escrow = BigInt(String(data.buyer.escrow_balance_paise ?? '0'));
  const credit = BigInt(String(data.buyer.approved_credit_paise ?? '0'));
  const unsettled = BigInt(String(data.buyer.unsettled_payables_paise ?? '0'));
  const holds = BigInt(String(data.buyer.active_holds_paise ?? '0'));
  const availableCredit = escrow + credit - unsettled - holds;

  return {
    buyer: data.buyer,
    dues: {
      escrowBalancePaise: escrow.toString(),
      approvedCreditPaise: credit.toString(),
      unsettledPayablesPaise: unsettled.toString(),
      activeHoldsPaise: holds.toString(),
      availableCreditPaise: (availableCredit > 0n ? availableCredit : 0n).toString(),
    },
    totals: {
      purchaseCount: data.totals.purchase_count,
      totalHammerPaise: data.totals.total_hammer_paise,
      totalPayablePaise: data.totals.total_payable_paise,
    },
    purchases: purchasesPage,
    receipts: data.receipts,
    paymentIntents: data.paymentIntents,
  };
}
