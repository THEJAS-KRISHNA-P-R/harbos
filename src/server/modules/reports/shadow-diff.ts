import type { DbPort } from '@server/ports/db.ts';
import { AppError } from '@server/platform/errors.ts';
import { fetchShadowDiffAllocationsByLot } from './repo.ts';

export async function computeShadowPilotDiff(
  readDb: DbPort,
  tenantId: string,
  csvText: string
) {
  const lines = csvText
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.length > 0);

  if (lines.length < 2) {
    throw new AppError(
      'VALIDATION_ERROR',
      'Shadow-diff CSV requires a header row (lotCode,hammerPaise,fishermanNetPaise,commissionPaise) and at least one row',
      400
    );
  }

  const dbRows = await fetchShadowDiffAllocationsByLot(readDb, tenantId);
  const dbMap = new Map<
    string,
    { hammerPaise: bigint; fishermanNetPaise: bigint; commissionPaise: bigint }
  >();
  for (const r of dbRows) {
    const h = BigInt(r.hammer_paise);
    const fn = BigInt(r.fisherman_net_paise);
    dbMap.set(r.lot_code.toUpperCase(), {
      hammerPaise: h,
      fishermanNetPaise: fn,
      commissionPaise: h - fn,
    });
  }

  const diffs: Array<{
    lotCode: string;
    matched: boolean;
    paperHammerPaise: string;
    systemHammerPaise: string;
    hammerDeltaPaise: string;
    paperFishermanNetPaise: string;
    systemFishermanNetPaise: string;
    fishermanNetDeltaPaise: string;
    paperCommissionPaise: string;
    systemCommissionPaise: string;
    commissionDeltaPaise: string;
  }> = [];

  let totalDivergentRows = 0;

  for (let i = 1; i < lines.length; i += 1) {
    const cols = lines[i]!.split(',').map((c) => c.trim());
    const lotCode = (cols[0] ?? '').toUpperCase();
    if (!lotCode) continue;

    let paperHammer = 0n;
    let paperNet = 0n;
    let paperComm = 0n;
    try {
      paperHammer = BigInt(cols[1] ?? '0');
      paperNet = BigInt(cols[2] ?? '0');
      paperComm = BigInt(cols[3] ?? '0');
    } catch {
      throw new AppError(
        'VALIDATION_ERROR',
        `Invalid integer paise values on CSV row ${i + 1} (${lotCode})`,
        400
      );
    }

    const sys = dbMap.get(lotCode) ?? {
      hammerPaise: 0n,
      fishermanNetPaise: 0n,
      commissionPaise: 0n,
    };

    const hammerDelta = sys.hammerPaise - paperHammer;
    const netDelta = sys.fishermanNetPaise - paperNet;
    const commDelta = sys.commissionPaise - paperComm;
    const matched = hammerDelta === 0n && netDelta === 0n && commDelta === 0n;
    if (!matched) totalDivergentRows += 1;

    diffs.push({
      lotCode,
      matched,
      paperHammerPaise: paperHammer.toString(),
      systemHammerPaise: sys.hammerPaise.toString(),
      hammerDeltaPaise: hammerDelta.toString(),
      paperFishermanNetPaise: paperNet.toString(),
      systemFishermanNetPaise: sys.fishermanNetPaise.toString(),
      fishermanNetDeltaPaise: netDelta.toString(),
      paperCommissionPaise: paperComm.toString(),
      systemCommissionPaise: sys.commissionPaise.toString(),
      commissionDeltaPaise: commDelta.toString(),
    });
  }

  return {
    zeroPaiseDivergence: totalDivergentRows === 0,
    totalCompared: diffs.length,
    totalDivergentRows,
    diffs,
  };
}
