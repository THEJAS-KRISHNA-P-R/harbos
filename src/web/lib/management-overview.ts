import type { BootstrapData, TenantRow } from './api.ts';

export interface PipelineStageSummary {
  id: 'weighed' | 'quality' | 'auctioned' | 'batched' | 'reconciled';
  label: string;
  count: number;
  secondaryValue: string;
  statusTone: 'ok' | 'warn' | 'neutral';
  detail: string;
}

export interface HarbourActionItem {
  id: string;
  severity: 'warn' | 'danger' | 'info';
  title: string;
  detail: string;
  countLabel: string;
  targetTab: 'today' | 'masterdata' | 'accounting' | 'reports' | 'audit';
  ctaLabel: string;
}

export interface HarbourExecutiveSummary {
  totalGtvPaise: bigint;
  totalFishermanNetPaise: bigint;
  totalBonusEscrowPaise: bigint;
  totalGramsLanded: bigint;
  totalGramsAllocated: bigint;
  reconciledBatchesCount: number;
  pendingBatchesCount: number;
  pendingBatchAmountPaise: bigint;
  pendingReversalsCount: number;
  reconciliationRatePct: number;
  pipeline: ReadonlyArray<PipelineStageSummary>;
  actionQueue: ReadonlyArray<HarbourActionItem>;
}

export interface TenantFleetSummary {
  totalTenants: number;
  keralaHarboursCount: number;
  strictFloorCount: number;
  warnFloorCount: number;
  activeTenantId: string | null;
}

function formatCompactInr(paise: bigint): string {
  const rupees = Number(paise) / 100;
  if (Math.abs(rupees) >= 100000) {
    return `₹${(rupees / 100000).toFixed(2)} L`;
  }
  return `₹${rupees.toLocaleString('en-IN', { maximumFractionDigits: 0 })}`;
}

function formatCompactKg(grams: bigint): string {
  const kg = Number(grams) / 1000;
  return `${kg.toLocaleString('en-IN', { maximumFractionDigits: 1 })} kg`;
}

export function buildHarbourExecutiveSummary(
  data: Pick<
    BootstrapData,
    'lots' | 'allocations' | 'payoutBatches' | 'reversals' | 'ledgerVerification'
  >
): HarbourExecutiveSummary {
  const lots = data.lots ?? [];
  const allocations = data.allocations ?? [];
  const batches = data.payoutBatches ?? [];
  const reversals = data.reversals ?? [];

  let totalGtvPaise = 0n;
  let totalFishermanNetPaise = 0n;
  let totalBonusEscrowPaise = 0n;
  let totalGramsAllocated = 0n;

  for (const alloc of allocations) {
    totalGtvPaise += BigInt(alloc.hammer_paise);
    totalFishermanNetPaise += BigInt(alloc.fisherman_net_paise);
    totalBonusEscrowPaise += BigInt(alloc.bonus_escrow_paise);
    totalGramsAllocated += BigInt(alloc.grams_allocated);
  }

  let totalGramsLanded = 0n;
  let qualityClearedLots = 0;
  let qualityRejectedLots = 0;
  let qualityPendingLots = 0;
  let openLotsCount = 0;

  for (const lot of lots) {
    totalGramsLanded += BigInt(lot.net_grams);
    if (lot.status === 'REJECTED_S21' || lot.inspection_grade === 'REJECTED_UNFIT') {
      qualityRejectedLots += 1;
    } else if (!lot.inspection_grade) {
      qualityPendingLots += 1;
    } else {
      qualityClearedLots += 1;
      if (lot.available_boxes > 0 && lot.status !== 'SOLD_OUT') {
        openLotsCount += 1;
      }
    }
  }

  let reconciledBatchesCount = 0;
  let pendingBatchesCount = 0;
  let pendingBatchAmountPaise = 0n;
  let totalBatchAmountPaise = 0n;

  for (const batch of batches) {
    const amt = BigInt(batch.total_amount_paise);
    totalBatchAmountPaise += amt;
    if (batch.status === 'RECONCILED_UTR') {
      reconciledBatchesCount += 1;
    } else {
      pendingBatchesCount += 1;
      pendingBatchAmountPaise += amt;
    }
  }

  const pendingReversalsCount = reversals.filter(
    (r) => r.status === 'PENDING_SECOND_APPROVAL'
  ).length;

  const reconciliationRatePct =
    batches.length > 0 ? Math.round((reconciledBatchesCount / batches.length) * 100) : 100;

  const pipeline: PipelineStageSummary[] = [
    {
      id: 'weighed',
      label: 'Landings Weighed',
      count: lots.length,
      secondaryValue: formatCompactKg(totalGramsLanded),
      statusTone: lots.length > 0 ? 'ok' : 'neutral',
      detail: `${lots.length} ${lots.length === 1 ? 'lot' : 'lots'} logged at quay`,
    },
    {
      id: 'quality',
      label: 'Quality Cleared',
      count: qualityClearedLots,
      secondaryValue:
        qualityRejectedLots > 0
          ? `${qualityRejectedLots} S21 hold`
          : qualityPendingLots > 0
          ? `${qualityPendingLots} awaiting QC`
          : '0 holds',
      statusTone: qualityRejectedLots > 0 || qualityPendingLots > 0 ? 'warn' : 'ok',
      detail: `${qualityClearedLots} of ${lots.length} cleared for pit`,
    },
    {
      id: 'auctioned',
      label: 'Auction Settled',
      count: allocations.length,
      secondaryValue: formatCompactInr(totalGtvPaise),
      statusTone: openLotsCount > 0 ? 'warn' : 'ok',
      detail: openLotsCount > 0 ? `${openLotsCount} open lots remaining` : 'All cleared lots sold',
    },
    {
      id: 'batched',
      label: 'Payout Batches',
      count: batches.length,
      secondaryValue: formatCompactInr(totalBatchAmountPaise),
      statusTone: batches.length > 0 ? 'ok' : 'neutral',
      detail: `${batches.length} bank instruction ${batches.length === 1 ? 'file' : 'files'}`,
    },
    {
      id: 'reconciled',
      label: 'UTR Reconciled',
      count: reconciledBatchesCount,
      secondaryValue: `${reconciliationRatePct}% closed`,
      statusTone: pendingBatchesCount > 0 ? 'warn' : 'ok',
      detail:
        pendingBatchesCount > 0
          ? `${pendingBatchesCount} awaiting nodal UTR`
          : 'Zero unexplained variance',
    },
  ];

  const actionQueue: HarbourActionItem[] = [];

  if (!data.ledgerVerification.verified) {
    actionQueue.push({
      id: 'ledger-integrity-alert',
      severity: 'danger',
      title: 'Ledger Hash Chain Verification Alert',
      detail: 'Immediate audit review required for hash-chain mismatch.',
      countLabel: 'CRITICAL',
      targetTab: 'audit',
      ctaLabel: 'Inspect Audit',
    });
  }

  if (pendingBatchesCount > 0) {
    actionQueue.push({
      id: 'pending-utr-batches',
      severity: 'warn',
      title: 'Bank UTR Reconciliation Pending',
      detail: `${formatCompactInr(pendingBatchAmountPaise)} across ${pendingBatchesCount} generated payout ${
        pendingBatchesCount === 1 ? 'batch' : 'batches'
      }.`,
      countLabel: `${pendingBatchesCount} pending`,
      targetTab: 'accounting',
      ctaLabel: 'Reconcile UTR',
    });
  }

  if (pendingReversalsCount > 0) {
    actionQueue.push({
      id: 'pending-dual-key-reversals',
      severity: 'warn',
      title: 'Dual-Key Reversals Awaiting 2nd Key',
      detail: 'Accountant reversal requests require Harbour Admin authorization.',
      countLabel: `${pendingReversalsCount} awaiting`,
      targetTab: 'accounting',
      ctaLabel: 'Review Queue',
    });
  }

  if (openLotsCount > 0) {
    actionQueue.push({
      id: 'open-auction-lots',
      severity: 'info',
      title: 'Open Lots Active on Auction Floor',
      detail: 'Weighed & cleared lots with remaining boxes available for clearing.',
      countLabel: `${openLotsCount} open`,
      targetTab: 'today',
      ctaLabel: 'View Floor',
    });
  }

  return {
    totalGtvPaise,
    totalFishermanNetPaise,
    totalBonusEscrowPaise,
    totalGramsLanded,
    totalGramsAllocated,
    reconciledBatchesCount,
    pendingBatchesCount,
    pendingBatchAmountPaise,
    pendingReversalsCount,
    reconciliationRatePct,
    pipeline,
    actionQueue,
  };
}

export function buildTenantFleetSummary(
  tenants: ReadonlyArray<TenantRow>,
  activeTenantId?: string | null
): TenantFleetSummary {
  let keralaHarboursCount = 0;
  let strictFloorCount = 0;
  let warnFloorCount = 0;

  for (const tenant of tenants) {
    if (tenant.centre_type.startsWith('KERALA_')) {
      keralaHarboursCount += 1;
    }
    if (tenant.floor_enforcement === 'BLOCK') {
      strictFloorCount += 1;
    } else if (tenant.floor_enforcement === 'WARN') {
      warnFloorCount += 1;
    }
  }

  return {
    totalTenants: tenants.length,
    keralaHarboursCount,
    strictFloorCount,
    warnFloorCount,
    activeTenantId: activeTenantId ?? tenants[0]?.tenant_id ?? null,
  };
}

export function filterTenantsByQuery(
  tenants: ReadonlyArray<TenantRow>,
  query: string
): ReadonlyArray<TenantRow> {
  const normalized = query.trim().toLowerCase();
  if (!normalized) return tenants;
  return tenants.filter(
    (t) =>
      t.name_en.toLowerCase().includes(normalized) ||
      t.slug.toLowerCase().includes(normalized) ||
      t.tenant_id.toLowerCase().includes(normalized) ||
      t.centre_type.toLowerCase().includes(normalized) ||
      t.active_policy_id.toLowerCase().includes(normalized)
  );
}
