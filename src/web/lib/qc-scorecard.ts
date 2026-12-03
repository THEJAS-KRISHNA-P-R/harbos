import type { InspectionGrade } from '@shared/ids.ts';

export type SensoryLevel = 3 | 2 | 1 | 0;

export interface QimSensoryInput {
  readonly eyes: SensoryLevel;
  readonly gills: SensoryLevel;
  readonly firmness: SensoryLevel;
  readonly odour: SensoryLevel;
  readonly coreTempC: number;
}

export interface QimEvaluationResult {
  readonly score: number;
  readonly maxScore: number;
  readonly coldChainStatus: 'OPTIMAL' | 'ELEVATED' | 'BREACH';
  readonly recommendedGrade: InspectionGrade;
  readonly generatedNotes: string;
}

export const QIM_CRITERIA_LABELS: Readonly<
  Record<
    'eyes' | 'gills' | 'firmness' | 'odour',
    {
      readonly title: string;
      readonly options: ReadonlyArray<{ readonly level: SensoryLevel; readonly label: string }>;
    }
  >
> = {
  eyes: {
    title: 'Eyes / Cornea',
    options: [
      { level: 3, label: 'Clear convex' },
      { level: 2, label: 'Flat slightly cloudy' },
      { level: 1, label: 'Sunken milky' },
      { level: 0, label: 'Opaque red' },
    ],
  },
  gills: {
    title: 'Gills Colour',
    options: [
      { level: 3, label: 'Bright red' },
      { level: 2, label: 'Pink / pale' },
      { level: 1, label: 'Brownish mucus' },
      { level: 0, label: 'Grey / sour' },
    ],
  },
  firmness: {
    title: 'Flesh Firmness',
    options: [
      { level: 3, label: 'Firm elastic' },
      { level: 2, label: 'Slightly soft' },
      { level: 1, label: 'Soft imprint' },
      { level: 0, label: 'Mushy / torn' },
    ],
  },
  odour: {
    title: 'Odour Profile',
    options: [
      { level: 3, label: 'Fresh sea breeze' },
      { level: 2, label: 'Neutral' },
      { level: 1, label: 'Mild sour' },
      { level: 0, label: 'Ammonia / putrid' },
    ],
  },
};

function labelFor(
  criterion: 'eyes' | 'gills' | 'firmness' | 'odour',
  level: SensoryLevel
): string {
  return (
    QIM_CRITERIA_LABELS[criterion].options.find((o) => o.level === level)?.label ?? ''
  );
}

/**
 * Pure MPEDA / EU Quality Index Method (QIM) sensory & cold-chain evaluator.
 * Produces an auditable 0–100 freshness index, cold-chain compliance flag,
 * recommended statutory grade, and standardized inspection notes.
 */
export function evaluateCatchQualityIndex(input: QimSensoryInput): QimEvaluationResult {
  const safeTemp = Number.isFinite(input.coreTempC) ? input.coreTempC : 2.0;
  const coldChainStatus: QimEvaluationResult['coldChainStatus'] =
    safeTemp <= 2.5 ? 'OPTIMAL' : safeTemp <= 4.0 ? 'ELEVATED' : 'BREACH';

  const sensorySum = input.eyes + input.gills + input.firmness + input.odour; // 0..12
  const tempPoints = coldChainStatus === 'OPTIMAL' ? 4 : coldChainStatus === 'ELEVATED' ? 2 : 0;
  const score = Math.round(((sensorySum + tempPoints) / 16) * 100);

  let recommendedGrade: InspectionGrade;
  if (input.odour === 0 || input.gills === 0 || input.firmness === 0 || safeTemp > 6.5 || score < 35) {
    recommendedGrade = 'REJECTED_UNFIT';
  } else if (score >= 85 && coldChainStatus === 'OPTIMAL') {
    recommendedGrade = 'A_EXPORT';
  } else if (score >= 60 && coldChainStatus !== 'BREACH') {
    recommendedGrade = 'A_DOMESTIC';
  } else {
    recommendedGrade = 'B_PROCESS';
  }

  const generatedNotes = `QIM ${score}/100 · Eyes: ${labelFor('eyes', input.eyes)}; Gills: ${labelFor(
    'gills',
    input.gills
  )}; Flesh: ${labelFor('firmness', input.firmness)}; Odour: ${labelFor(
    'odour',
    input.odour
  )}; Core Temp ${safeTemp.toFixed(1)}°C (${coldChainStatus}).`;

  return {
    score,
    maxScore: 100,
    coldChainStatus,
    recommendedGrade,
    generatedNotes,
  };
}
