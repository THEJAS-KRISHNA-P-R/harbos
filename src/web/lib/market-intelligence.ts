import type { AllocationRow, LotRow, SpeciesRow } from '@web/lib/api.ts';

export interface SpeciesMarketRateRow {
  readonly speciesId: string;
  readonly code: string;
  readonly nameEn: string;
  readonly nameMl: string;
  readonly floorPricePaisePerKg: bigint;
  readonly avgPricePaisePerKg: bigint;
  readonly highPricePaisePerKg: bigint;
  readonly lowPricePaisePerKg: bigint;
  readonly landedGrams: bigint;
  readonly soldGrams: bigint;
  readonly salesCount: number;
  readonly deltaVsFloorPct: number;
  readonly trend: 'ABOVE_FLOOR' | 'AT_FLOOR' | 'BELOW_FLOOR' | 'NO_SALES';
}

/**
 * Computes real-time daily harbour mandi catch rates per species:
 * volume-weighted average ₹/kg, high/low cleared rates, landed & sold volume,
 * and percentage spread over the statutory Section 19 floor price.
 */
export function computeDailySpeciesMarketRates(params: {
  readonly species: ReadonlyArray<SpeciesRow>;
  readonly lots: ReadonlyArray<LotRow>;
  readonly allocations: ReadonlyArray<AllocationRow>;
}): ReadonlyArray<SpeciesMarketRateRow> {
  const lotById = new Map<string, LotRow>();
  const landedBySpecies = new Map<string, bigint>();

  for (const lot of params.lots) {
    lotById.set(lot.lot_id, lot);
    const prev = landedBySpecies.get(lot.species_id) ?? 0n;
    landedBySpecies.set(lot.species_id, prev + BigInt(lot.net_grams));
  }

  const statsBySpecies = new Map<
    string,
    { totalHammer: bigint; totalGrams: bigint; high: bigint; low: bigint; count: number }
  >();

  for (const alloc of params.allocations) {
    const lot = lotById.get(alloc.lot_id);
    if (!lot) continue;
    const grams = BigInt(alloc.grams_allocated);
    if (grams <= 0n) continue;
    const hammer = BigInt(alloc.hammer_paise);
    const ratePerKg = (hammer * 1000n) / grams;

    const existing = statsBySpecies.get(lot.species_id);
    if (!existing) {
      statsBySpecies.set(lot.species_id, {
        totalHammer: hammer,
        totalGrams: grams,
        high: ratePerKg,
        low: ratePerKg,
        count: 1,
      });
    } else {
      existing.totalHammer += hammer;
      existing.totalGrams += grams;
      if (ratePerKg > existing.high) existing.high = ratePerKg;
      if (ratePerKg < existing.low) existing.low = ratePerKg;
      existing.count += 1;
    }
  }

  return params.species
    .map((sp): SpeciesMarketRateRow => {
      const floor = BigInt(sp.floor_price_paise_per_kg);
      const landedGrams = landedBySpecies.get(sp.species_id) ?? 0n;
      const st = statsBySpecies.get(sp.species_id);

      if (!st || st.totalGrams <= 0n) {
        return {
          speciesId: sp.species_id,
          code: sp.code,
          nameEn: sp.name_en,
          nameMl: sp.name_ml,
          floorPricePaisePerKg: floor,
          avgPricePaisePerKg: floor,
          highPricePaisePerKg: floor,
          lowPricePaisePerKg: floor,
          landedGrams,
          soldGrams: 0n,
          salesCount: 0,
          deltaVsFloorPct: 0,
          trend: 'NO_SALES',
        };
      }

      const avg = (st.totalHammer * 1000n) / st.totalGrams;
      const deltaPct =
        floor > 0n ? Number((((avg - floor) * 1000n) / floor)) / 10 : 0;

      const trend: SpeciesMarketRateRow['trend'] =
        avg > floor ? 'ABOVE_FLOOR' : avg < floor ? 'BELOW_FLOOR' : 'AT_FLOOR';

      return {
        speciesId: sp.species_id,
        code: sp.code,
        nameEn: sp.name_en,
        nameMl: sp.name_ml,
        floorPricePaisePerKg: floor,
        avgPricePaisePerKg: avg,
        highPricePaisePerKg: st.high,
        lowPricePaisePerKg: st.low,
        landedGrams,
        soldGrams: st.totalGrams,
        salesCount: st.count,
        deltaVsFloorPct: Number(deltaPct.toFixed(1)),
        trend,
      };
    })
    .sort((a, b) => {
      if (b.salesCount !== a.salesCount) return b.salesCount - a.salesCount;
      if (b.landedGrams !== a.landedGrams) return b.landedGrams > a.landedGrams ? 1 : -1;
      return a.nameEn.localeCompare(b.nameEn);
    });
}

/**
 * Pure Dutch Clock live price calculation derived strictly from server timestamp
 * so all connected pit tablets, buyer phones, and harbour TV boards show the exact same drop rate.
 */
export function computeDutchClockCurrentPricePaise(params: {
  readonly startPricePaise: bigint;
  readonly stepPaise: bigint;
  readonly floorPricePaise: bigint;
  readonly intervalSec: number;
  readonly startedAtMs: number;
  readonly nowMs: number;
}): { readonly currentPricePaise: bigint; readonly ticksElapsed: number; readonly atFloor: boolean } {
  const safeIntervalMs = Math.max(1000, params.intervalSec * 1000);
  const elapsedMs = Math.max(0, params.nowMs - params.startedAtMs);
  const ticksElapsed = Math.floor(elapsedMs / safeIntervalMs);
  const drop = BigInt(ticksElapsed) * (params.stepPaise > 0n ? params.stepPaise : 0n);
  const candidate = params.startPricePaise - drop;
  if (candidate <= params.floorPricePaise) {
    return {
      currentPricePaise: params.floorPricePaise,
      ticksElapsed,
      atFloor: true,
    };
  }
  return {
    currentPricePaise: candidate,
    ticksElapsed,
    atFloor: false,
  };
}
