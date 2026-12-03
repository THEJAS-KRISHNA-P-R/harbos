export interface GrossToNetTareInput {
  readonly grossKg: number;
  readonly boxes: number;
  readonly crateTareKgPerBox: number;
  readonly iceDeductionPct: number;
}

export interface GrossToNetTareResult {
  readonly grossKg: number;
  readonly boxes: number;
  readonly totalCrateTareKg: number;
  readonly netAfterCrateKg: number;
  readonly iceAllowanceKg: number;
  readonly netCatchKg: number;
  readonly netGrams: bigint;
  readonly avgNetKgPerBox: number;
  readonly isValid: boolean;
}

export interface DockCratePreset {
  readonly id: 'BLUE_CRATE' | 'INSULATED_BOX' | 'BAMBOO_BASKET' | 'DIRECT_NET';
  readonly label: string;
  readonly tareKgPerBox: number;
  readonly defaultIcePct: number;
}

export const DOCK_CRATE_PRESETS: ReadonlyArray<DockCratePreset> = [
  { id: 'BLUE_CRATE', label: 'Blue HDPE Crate (2.0 kg)', tareKgPerBox: 2.0, defaultIcePct: 5 },
  { id: 'INSULATED_BOX', label: 'Insulated Ice Box (3.5 kg)', tareKgPerBox: 3.5, defaultIcePct: 8 },
  { id: 'BAMBOO_BASKET', label: 'Harbour Basket (1.2 kg)', tareKgPerBox: 1.2, defaultIcePct: 0 },
  { id: 'DIRECT_NET', label: 'Direct Net (0 kg tare)', tareKgPerBox: 0, defaultIcePct: 0 },
];

/**
 * Pure dockside gross-to-net catch weight calculation.
 * Deducts standardized plastic crate tare (per box) and agreed crushed-ice meltage %
 * to produce exact integer grams for statutory lot weighment under Kerala Act 16 of 2021.
 */
export function computeNetCatchFromGross(input: GrossToNetTareInput): GrossToNetTareResult {
  const grossKg = Number.isFinite(input.grossKg) && input.grossKg > 0 ? input.grossKg : 0;
  const boxes = Math.max(1, Math.round(Number.isFinite(input.boxes) ? input.boxes : 1));
  const crateTareKgPerBox =
    Number.isFinite(input.crateTareKgPerBox) && input.crateTareKgPerBox > 0
      ? Math.min(20, input.crateTareKgPerBox)
      : 0;
  const iceDeductionPct =
    Number.isFinite(input.iceDeductionPct) && input.iceDeductionPct > 0
      ? Math.min(25, input.iceDeductionPct)
      : 0;

  const totalCrateTareKg = Number((boxes * crateTareKgPerBox).toFixed(3));
  const netAfterCrateKg = Math.max(0, Number((grossKg - totalCrateTareKg).toFixed(3)));
  const iceAllowanceKg = Number(((netAfterCrateKg * iceDeductionPct) / 100).toFixed(3));
  const netCatchKg = Math.max(0, Number((netAfterCrateKg - iceAllowanceKg).toFixed(3)));
  const netGrams = BigInt(Math.round(netCatchKg * 1000));
  const avgNetKgPerBox = boxes > 0 ? Number((netCatchKg / boxes).toFixed(2)) : 0;

  return {
    grossKg,
    boxes,
    totalCrateTareKg,
    netAfterCrateKg,
    iceAllowanceKg,
    netCatchKg,
    netGrams,
    avgNetKgPerBox,
    isValid: netGrams > 0n,
  };
}
