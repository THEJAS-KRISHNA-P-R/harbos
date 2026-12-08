import React, { useMemo, useState } from 'react';
import { Calculator, Check } from 'lucide-react';
import { Button, Input } from '@web/ui/index.tsx';
import {
  computeNetCatchFromGross,
  DOCK_CRATE_PRESETS,
  type DockCratePreset,
} from '@web/lib/weighing-tare.ts';

export interface CrateTareCalculatorPanelProps {
  readonly boxes: number;
  readonly onApplyNetKg: (netKg: string, summaryNote: string) => void;
}

const ICE_PCT_OPTIONS: ReadonlyArray<number> = [0, 5, 8, 10];

export const CrateTareCalculatorPanel: React.FC<CrateTareCalculatorPanelProps> = ({
  boxes,
  onApplyNetKg,
}) => {
  const [presetId, setPresetId] = useState<DockCratePreset['id']>('BLUE_CRATE');
  const [grossKgInput, setGrossKgInput] = useState('170');
  const [crateTareKg, setCrateTareKg] = useState('2.0');
  const [icePct, setIcePct] = useState<number>(5);

  const safeBoxes = Math.max(1, boxes);

  const result = useMemo(
    () =>
      computeNetCatchFromGross({
        grossKg: Number(grossKgInput) || 0,
        boxes: safeBoxes,
        crateTareKgPerBox: Number(crateTareKg) || 0,
        iceDeductionPct: icePct,
      }),
    [grossKgInput, safeBoxes, crateTareKg, icePct]
  );

  const handleSelectPreset = (preset: DockCratePreset): void => {
    setPresetId(preset.id);
    setCrateTareKg(String(preset.tareKgPerBox));
    setIcePct(preset.defaultIcePct);
  };

  return (
    <div
      data-testid="weighing-tare-panel"
      className="p-3.5 sm:p-4 rounded-[var(--radius-panel)] bg-[var(--bg-sunken)]/70 border border-[var(--border-hair)] flex flex-col gap-3"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="text-xs font-bold text-[var(--text-primary)] inline-flex items-center gap-1.5">
          <Calculator className="w-3.5 h-3.5 text-[var(--brand)] shrink-0" />
          <span>Gross Scale → Net Catch Tare Calculator ({safeBoxes} boxes)</span>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {DOCK_CRATE_PRESETS.map((preset) => (
            <button
              key={preset.id}
              type="button"
              data-testid={`tare-preset-${preset.id}`}
              onClick={() => handleSelectPreset(preset)}
              className={`h-8 px-2.5 rounded-[var(--radius-control)] text-[11.5px] font-semibold border transition-all active:translate-y-[0.5px] cursor-pointer ${
                presetId === preset.id
                  ? 'bg-[var(--brand)] text-[var(--brand-fg)] border-[var(--brand-hover)] shadow-[var(--shadow-btn-primary)]'
                  : 'bg-[var(--btn-surface)] text-[var(--text-primary)] border-[var(--control-border)] shadow-[var(--shadow-btn)] hover:bg-[var(--btn-surface-hover)] hover:border-[var(--brand)]/60'
              }`}
            >
              {preset.label}
            </button>
          ))}
        </div>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 items-end">
        <Input
          label="Gross Scale Weight (kg)"
          type="number"
          step="0.1"
          mono
          data-testid="tare-gross-input"
          value={grossKgInput}
          onChange={(e) => setGrossKgInput(e.target.value)}
        />
        <Input
          label="Crate Tare / Box (kg)"
          type="number"
          step="0.1"
          min={0}
          mono
          value={crateTareKg}
          onChange={(e) => setCrateTareKg(e.target.value)}
        />
        <div className="flex flex-col gap-1">
          <span className="text-xs font-semibold text-[var(--text-secondary)]">
            Crushed Ice Allowance
          </span>
          <div className="flex items-center gap-1.5">
            {ICE_PCT_OPTIONS.map((pct) => (
              <button
                key={pct}
                type="button"
                onClick={() => setIcePct(pct)}
                className={`flex-1 h-9 rounded-[var(--radius-control)] text-xs font-semibold tabular-nums border transition-all active:translate-y-[0.5px] cursor-pointer ${
                  icePct === pct
                    ? 'bg-[var(--brand-soft)] text-[var(--brand-soft-fg)] border-[var(--brand)] ring-2 ring-[var(--brand)]/15'
                    : 'bg-[var(--btn-surface)] text-[var(--text-primary)] border-[var(--control-border)] shadow-[var(--shadow-btn)] hover:bg-[var(--btn-surface-hover)] hover:border-[var(--brand)]/60'
                }`}
              >
                {pct}%
              </button>
            ))}
          </div>
        </div>
      </div>

      <div className="pt-2.5 border-t border-[var(--border-hair)] flex flex-wrap items-center justify-between gap-3">
        <div className="text-xs text-[var(--text-secondary)] tabular-nums flex flex-wrap items-center gap-x-2.5 gap-y-1">
          <span>Gross {result.grossKg.toFixed(1)} kg</span>
          <span>− Crate {result.totalCrateTareKg.toFixed(1)} kg</span>
          <span>− Ice ({icePct}%) {result.iceAllowanceKg.toFixed(2)} kg</span>
          <span className="font-bold text-[var(--brand)]" data-testid="tare-net-result">
            = Net {result.netCatchKg.toFixed(3)} kg ({result.avgNetKgPerBox} kg/box)
          </span>
        </div>
        <Button
          type="button"
          variant="primary"
          size="sm"
          data-testid="tare-apply-net-btn"
          disabled={!result.isValid}
          icon={<Check className="w-3.5 h-3.5" />}
          onClick={() =>
            onApplyNetKg(
              result.netCatchKg.toFixed(3),
              `Applied net ${result.netCatchKg.toFixed(3)} kg from ${result.grossKg.toFixed(
                1
              )} kg gross (${result.totalCrateTareKg.toFixed(1)} kg crate tare, ${icePct}% ice).`
            )
          }
        >
          Use Net {result.netCatchKg.toFixed(2)} kg
        </Button>
      </div>
    </div>
  );
};
