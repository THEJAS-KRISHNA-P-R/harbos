import {
  formatInrFromPaise,
  formatKgFromGrams,
  type BootstrapData,
} from '@web/lib/api.ts';
import type { SpeciesMarketRateRow } from '@web/lib/market-intelligence.ts';

/**
 * Formats a concise, executive daily harbour morning shift briefing for
 * Harbour Management Societies (HMS) to share via WhatsApp or archive at shift close.
 */
export function buildHarbourDailyBriefingText(params: {
  readonly data: BootstrapData;
  readonly marketRates: ReadonlyArray<SpeciesMarketRateRow>;
  readonly locale: 'en' | 'ml';
  readonly generatedAtIso?: string;
}): string {
  const { data, marketRates, locale } = params;
  const harbourName = data.tenant?.name_en ?? 'Munambam Fishing Harbour (HMS)';
  const dateStr = (params.generatedAtIso ?? new Date().toISOString()).slice(0, 10);

  const totalLandedGrams = data.lots.reduce((acc, l) => acc + BigInt(l.net_grams), 0n);
  const totalGtvPaise = data.allocations.reduce((acc, a) => acc + BigInt(a.hammer_paise), 0n);
  const totalFisherNetPaise = data.allocations.reduce(
    (acc, a) => acc + BigInt(a.fisherman_net_paise),
    0n
  );
  const totalBonusPaise = data.allocations.reduce(
    (acc, a) => acc + BigInt(a.bonus_escrow_paise),
    0n
  );
  const totalBuyerDuePaise = data.buyers.reduce(
    (acc, b) => acc + BigInt(b.unsettled_payables_paise),
    0n
  );
  const openLotsCount = data.lots.filter(
    (l) => l.available_boxes > 0 && l.inspection_grade !== 'REJECTED_UNFIT'
  ).length;
  const reconciledCount = data.payoutBatches.filter(
    (b) => b.status === 'RECONCILED_UTR'
  ).length;

  const topRates = marketRates
    .filter((r) => r.salesCount > 0)
    .slice(0, 4)
    .map(
      (r) =>
        `• ${r.nameEn}: ${formatInrFromPaise(r.avgPricePaisePerKg)}/kg (${
          r.deltaVsFloorPct >= 0 ? '+' : ''
        }${r.deltaVsFloorPct}% vs floor)`
    );

  if (locale === 'ml') {
    return [
      `*${harbourName} — ദൈനംദിന ഹാർബർ റിപ്പോർട്ട് (${dateStr})*`,
      `────────────────────`,
      `ആകെ മത്സ്യ വരവ്: *${formatKgFromGrams(totalLandedGrams)}* (${data.lots.length} ലോട്ടുകൾ · ${openLotsCount} ബാക്കി)`,
      `ആകെ ലേല വിറ്റുവരവ് (GTV): *${formatInrFromPaise(totalGtvPaise)}* (${data.allocations.length} വിൽപ്പനകൾ)`,
      `മത്സ്യത്തൊഴിലാളി വിഹിതം (95%): ${formatInrFromPaise(totalFisherNetPaise)}`,
      `വാർഷിക ബോണസ് എസ്ക്രോ (2%): ${formatInrFromPaise(totalBonusPaise)}`,
      `വാങ്ങുന്നവരുടെ കുടിശ്ശിക: ${formatInrFromPaise(totalBuyerDuePaise)}`,
      `ബാങ്ക് UTR തീർപ്പാക്കൽ: ${reconciledCount}/${data.payoutBatches.length} ബാച്ചുകൾ`,
      ...(topRates.length > 0 ? [`────────────────────`, `*ഇന്നത്തെ പ്രധാന വിലകൾ:*`, ...topRates] : []),
      `────────────────────`,
      `കേരള ആക്ട് 16/2021 · ലെഡ്ജർ ഹാഷ്: ${data.ledgerVerification.headHash.slice(0, 12)}`,
    ].join('\n');
  }

  return [
    `*${harbourName} — Daily Harbour Shift Briefing (${dateStr})*`,
    `────────────────────`,
    `Total Landings: *${formatKgFromGrams(totalLandedGrams)}* (${data.lots.length} lots · ${openLotsCount} open)`,
    `Gross Trade Value (GTV): *${formatInrFromPaise(totalGtvPaise)}* (${data.allocations.length} cleared sales)`,
    `Fisherman Net Payout (95%): ${formatInrFromPaise(totalFisherNetPaise)}`,
    `Annual Bonus Escrow (2%): ${formatInrFromPaise(totalBonusPaise)}`,
    `Unsettled Buyer Dues: ${formatInrFromPaise(totalBuyerDuePaise)}`,
    `Bank UTR Reconciliation: ${reconciledCount}/${data.payoutBatches.length} batches closed`,
    ...(topRates.length > 0 ? [`────────────────────`, `*Top Cleared Mandi Rates:*`, ...topRates] : []),
    `────────────────────`,
    `Kerala Act 16 of 2021 · Audit Head: ${data.ledgerVerification.headHash.slice(0, 12)}`,
  ].join('\n');
}
