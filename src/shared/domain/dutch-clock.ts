import type { FloorEnforcement } from '@shared/ids.ts';

export interface DutchClockParams {
  readonly startPricePaise: bigint;
  readonly stepPaise: bigint;
  readonly intervalSec: number;
  readonly startedAtIso: string;
  readonly nowMs: number;
  readonly speciesFloorPricePaise?: bigint | null | undefined;
  readonly explicitDutchFloorPaise?: bigint | null | undefined;
  readonly floorEnforcement: FloorEnforcement;
}

export interface DutchClockComputation {
  readonly currentPricePaise: bigint;
  readonly effectiveFloorPaise: bigint;
  readonly elapsedTicks: number;
  readonly reachedFloor: boolean;
  readonly nextTickInMs: number;
}

/**
 * Pure server-authoritative Dutch descending clock calculator.
 *
 * Used identically on the server (when processing atomic buyer `stop` requests)
 * and on clients (using `Date.now() + serverTimeOffsetMs`) so both converge to
 * the exact same paise price and stop cleanly at the §19 floor when enforcement='BLOCK'.
 */
export function computeDutchClockPrice(params: DutchClockParams): DutchClockComputation {
  const startMs = Date.parse(params.startedAtIso);
  const safeIntervalSec = Math.max(1, Math.min(60, Math.floor(params.intervalSec || 3)));
  const intervalMs = safeIntervalSec * 1000;
  const safeStep = params.stepPaise > 0n ? params.stepPaise : 1000n;
  const safeStart = params.startPricePaise > 0n ? params.startPricePaise : 1000n;

  const speciesFloor =
    params.speciesFloorPricePaise && params.speciesFloorPricePaise > 0n
      ? params.speciesFloorPricePaise
      : 0n;
  const explicitFloor =
    params.explicitDutchFloorPaise && params.explicitDutchFloorPaise > 0n
      ? params.explicitDutchFloorPaise
      : 0n;

  let effectiveFloorPaise = 100n;
  if (params.floorEnforcement === 'BLOCK' && speciesFloor > effectiveFloorPaise) {
    effectiveFloorPaise = speciesFloor;
  }
  if (explicitFloor > effectiveFloorPaise) {
    effectiveFloorPaise = explicitFloor;
  }
  if (effectiveFloorPaise > safeStart) {
    effectiveFloorPaise = safeStart;
  }

  if (Number.isNaN(startMs) || params.nowMs <= startMs) {
    return {
      currentPricePaise: safeStart,
      effectiveFloorPaise,
      elapsedTicks: 0,
      reachedFloor: safeStart <= effectiveFloorPaise,
      nextTickInMs: intervalMs,
    };
  }

  const elapsedMs = params.nowMs - startMs;
  const elapsedTicks = Math.floor(elapsedMs / intervalMs);
  const drop = BigInt(elapsedTicks) * safeStep;
  const rawPrice = safeStart > drop ? safeStart - drop : 0n;
  const reachedFloor = rawPrice <= effectiveFloorPaise;
  const currentPricePaise = reachedFloor ? effectiveFloorPaise : rawPrice;
  const nextTickInMs = reachedFloor ? 0 : intervalMs - (elapsedMs % intervalMs);

  return {
    currentPricePaise,
    effectiveFloorPaise,
    elapsedTicks,
    reachedFloor,
    nextTickInMs,
  };
}
