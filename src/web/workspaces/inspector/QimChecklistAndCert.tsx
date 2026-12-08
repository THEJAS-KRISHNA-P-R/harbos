import React, { useMemo, useState } from 'react';
import { ClipboardCheck, Printer, ShieldCheck, ThermometerSnowflake } from 'lucide-react';
import { Badge, Button, Modal, humanizeCode } from '@web/ui/index.tsx';
import { QrCodeSvg } from '@web/shared/QrCodeSvg.tsx';
import {
  formatKgFromGrams,
  type LotRow,
  type SpeciesRow,
  type VesselRow,
} from '@web/lib/api.ts';
import type { InspectionGrade } from '@shared/ids.ts';
import {
  evaluateCatchQualityIndex,
  QIM_CRITERIA_LABELS,
  type SensoryLevel,
} from '@web/lib/qc-scorecard.ts';

export const QimSensoryChecklist: React.FC<{
  readonly coreTempC: number;
  readonly onApplyScorecard: (grade: InspectionGrade, notes: string, score: number) => void;
}> = ({ coreTempC, onApplyScorecard }) => {
  const [eyes, setEyes] = useState<SensoryLevel>(3);
  const [gills, setGills] = useState<SensoryLevel>(3);
  const [firmness, setFirmness] = useState<SensoryLevel>(3);
  const [odour, setOdour] = useState<SensoryLevel>(3);

  const evaluation = useMemo(
    () => evaluateCatchQualityIndex({ eyes, gills, firmness, odour, coreTempC }),
    [eyes, gills, firmness, odour, coreTempC]
  );

  const rows: ReadonlyArray<{
    readonly key: 'eyes' | 'gills' | 'firmness' | 'odour';
    readonly value: SensoryLevel;
    readonly setValue: (v: SensoryLevel) => void;
  }> = [
    { key: 'eyes', value: eyes, setValue: setEyes },
    { key: 'gills', value: gills, setValue: setGills },
    { key: 'firmness', value: firmness, setValue: setFirmness },
    { key: 'odour', value: odour, setValue: setOdour },
  ];

  return (
    <div
      data-testid="inspector-qim-checklist"
      className="p-4 rounded-[var(--radius-panel)] bg-[var(--bg-sunken)]/70 border border-[var(--border-hair)] flex flex-col gap-3"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <ClipboardCheck className="w-4 h-4 text-[var(--brand)] shrink-0" />
          <span className="text-xs font-bold text-[var(--text-primary)]">
            MPEDA / EU Sensory Freshness Scorecard (QIM)
          </span>
        </div>
        <div className="flex items-center gap-2">
          <span
            data-testid="qim-live-score"
            className="text-xs font-bold tabular-nums text-[var(--brand)]"
          >
            Score {evaluation.score}/100
          </span>
          <Badge
            tone={
              evaluation.recommendedGrade === 'REJECTED_UNFIT'
                ? 'danger'
                : evaluation.recommendedGrade === 'A_EXPORT'
                ? 'ok'
                : 'info'
            }
            label={`Suggests ${humanizeCode(evaluation.recommendedGrade)}`}
          />
        </div>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-2.5">
        {rows.map(({ key, value, setValue }) => {
          const meta = QIM_CRITERIA_LABELS[key];
          return (
            <div
              key={key}
              className="rounded-[var(--radius-control)] bg-[var(--bg-surface)] border border-[var(--border-hair)] p-2.5 flex flex-col gap-1.5"
            >
              <span className="text-[11px] font-semibold text-[var(--text-secondary)]">
                {meta.title}
              </span>
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-1">
                {meta.options.map((opt) => {
                  const selected = value === opt.level;
                  return (
                    <button
                      key={opt.level}
                      type="button"
                      data-testid={`qim-${key}-${opt.level}`}
                      onClick={() => setValue(opt.level)}
                      className={`px-2 py-1.5 rounded-[var(--radius-control)] text-[11px] font-semibold border text-center transition-all active:translate-y-[0.5px] cursor-pointer ${
                        selected
                          ? opt.level === 0
                            ? 'bg-[var(--danger-bg)] text-[var(--danger-fg)] border-[var(--danger)]'
                            : 'bg-[var(--brand)] text-[var(--brand-fg)] border-[var(--brand-hover)] shadow-[var(--shadow-btn-primary)]'
                          : 'bg-[var(--btn-surface)] text-[var(--text-primary)] border-[var(--control-border)] shadow-[var(--shadow-btn)] hover:bg-[var(--btn-surface-hover)] hover:border-[var(--brand)]/55'
                      }`}
                    >
                      {opt.label}
                    </button>
                  );
                })}
              </div>
            </div>
          );
        })}
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
        <p className="text-[11px] text-[var(--text-muted)] flex-1 min-w-[200px]">
          {evaluation.generatedNotes}
        </p>
        <Button
          type="button"
          variant="secondary"
          size="sm"
          data-testid="apply-qim-btn"
          icon={<ShieldCheck className="w-3.5 h-3.5" />}
          onClick={() =>
            onApplyScorecard(
              evaluation.recommendedGrade,
              evaluation.generatedNotes,
              evaluation.score
            )
          }
        >
          Apply Grade &amp; Notes
        </Button>
      </div>
    </div>
  );
};

export const ExportHealthCertModal: React.FC<{
  readonly open: boolean;
  readonly onClose: () => void;
  readonly lot: LotRow | null;
  readonly species?: SpeciesRow | undefined;
  readonly vessel?: VesselRow | undefined;
  readonly harbourName: string;
}> = ({ open, onClose, lot, species, vessel, harbourName }) => {
  const certId = lot ? `MPEDA-HC-${lot.lot_code.replace(/[^A-Za-z0-9]/g, '').slice(-10)}` : '';
  const qrPayload = lot
    ? `HARBOUROS|QC|${certId}|${lot.lot_code}|${lot.inspection_grade}|${lot.core_temp_c}C|${lot.qr_signature.slice(0, 12)}`
    : '';

  return (
    <Modal
      open={open && Boolean(lot)}
      onClose={onClose}
      title="Catch Quality & Cold-Chain Health Certificate"
      description="Kerala Act 16 of 2021 §21 · Export & Domestic Food Safety Traceability Record"
      footer={
        <>
          <Button variant="outline" onClick={onClose}>
            Close
          </Button>
          <Button
            variant="primary"
            icon={<Printer className="w-4 h-4" />}
            onClick={() => window.print()}
          >
            Print Health Certificate
          </Button>
        </>
      }
    >
      {lot && (
        <div
          data-testid="inspector-health-cert-modal"
          className="rounded-[var(--radius-panel)] border border-[var(--border-hair)] bg-[var(--bg-surface)] p-4 flex flex-col gap-4"
        >
          <div className="flex items-start justify-between gap-3 border-b border-[var(--border-hair)] pb-3">
            <div>
              <div className="text-[11px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                {harbourName} · Statutory Quality Gate (§21)
              </div>
              <div className="text-base font-bold font-mono-code text-[var(--text-primary)] mt-0.5">
                {certId}
              </div>
            </div>
            <Badge
              tone={
                lot.inspection_grade === 'REJECTED_UNFIT'
                  ? 'danger'
                  : lot.inspection_grade === 'A_EXPORT'
                  ? 'ok'
                  : 'info'
              }
              label={lot.inspection_grade}
            />
          </div>

          <div className="flex flex-col sm:flex-row items-center gap-4">
            <div className="p-2.5 rounded-[var(--radius-control)] border border-[var(--border-hair)] bg-[var(--bg-surface)] shrink-0">
              <QrCodeSvg value={qrPayload} size={132} title={`Health Certificate ${certId}`} />
            </div>
            <dl className="flex-1 w-full grid grid-cols-2 gap-x-4 gap-y-2 text-xs">
              <div>
                <dt className="text-[var(--text-muted)]">Lot Code</dt>
                <dd className="font-bold font-mono-code text-[var(--text-primary)]">{lot.lot_code}</dd>
              </div>
              <div>
                <dt className="text-[var(--text-muted)]">Species</dt>
                <dd className="font-semibold text-[var(--text-primary)]">
                  {species?.name_en ?? lot.species_id}
                </dd>
              </div>
              <div>
                <dt className="text-[var(--text-muted)]">Scientific Name</dt>
                <dd className="italic text-[var(--text-secondary)]">
                  {species?.scientific_name ?? '—'}
                </dd>
              </div>
              <div>
                <dt className="text-[var(--text-muted)]">Landing Vessel</dt>
                <dd className="font-semibold text-[var(--text-primary)]">
                  {vessel ? `${vessel.vessel_name_en} (${vessel.registration_no})` : lot.vessel_id}
                </dd>
              </div>
              <div>
                <dt className="text-[var(--text-muted)]">Core Temperature</dt>
                <dd className="font-bold tabular-nums text-[var(--brand)] inline-flex items-center gap-1">
                  <ThermometerSnowflake className="w-3.5 h-3.5" />
                  {lot.core_temp_c}°C
                </dd>
              </div>
              <div>
                <dt className="text-[var(--text-muted)]">Certified Net Weight</dt>
                <dd className="font-bold tabular-nums text-[var(--text-primary)]">
                  {formatKgFromGrams(lot.net_grams)} ({lot.total_boxes} boxes)
                </dd>
              </div>
            </dl>
          </div>

          <div className="rounded-[var(--radius-control)] bg-[var(--bg-sunken)] px-3.5 py-2.5 text-xs text-[var(--text-secondary)]">
            <span className="font-semibold text-[var(--text-primary)]">Inspector Remarks: </span>
            {lot.inspection_notes || 'Cleared under statutory harbour inspection.'}
          </div>
        </div>
      )}
    </Modal>
  );
};
