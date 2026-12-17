import React, { useEffect, useState } from 'react';
import { Upload, CheckCircle2, AlertTriangle, FileSpreadsheet } from 'lucide-react';
import { Button, Card, Badge, Disclosure, Select, Toast, SkeletonCard, SkeletonList } from '@web/ui/index.tsx';
import { apiRequest, type BootstrapData } from '@web/lib/api.ts';
import { useI18n } from '@web/i18n/index.tsx';
import { ClerkMasterdataForms, type ClerkFormTab } from './ClerkMasterdataForms.tsx';

type MasterdataEntityType =
  | 'coop-societies'
  | 'fishermen'
  | 'vessels'
  | 'buyers'
  | 'species'
  | 'licences';

interface CsvImportResponse {
  dryRun: boolean;
  entityType: string;
  totalRows: number;
  validRows: number;
  committed: boolean;
  errors: ReadonlyArray<{ row: number; field: string; message: string }>;
}

const SAMPLE_CSV_TEMPLATES: Record<MasterdataEntityType, string> = {
  'coop-societies':
    'societyId,regNo,nameEn,nameMl\nSOC-PILOT-01,KL-EKM-COOP-901,Azheekode Coastal Society,അഴീക്കോട് തീരദേശ സംഘം',
  fishermen:
    'fishermanId,fullName,phoneE164,welfareBoardNo,coopSocietyId\nFSH-PILOT-01,Rajan Varghese,+919847123456,KFWFB-9001,SOC-MUN-01',
  vessels:
    'vesselId,registrationNo,vesselNameEn,vesselNameMl,ownerFishermanId,hasActiveSocietyLoan\nVSL-PILOT-01,IND-KL-07-MM-901,St. Jude Star,സെന്റ് ജൂഡ് സ്റ്റാർ,FSH-01,false',
  buyers:
    'buyerId,buyerName,paddleNo,gstin,escrowBalancePaise,approvedCreditPaise\nBUY-PILOT-01,Malabar Cold Exports,188,32AAACM3025E1Z5,5000000,10000000',
  species:
    'speciesId,code,nameEn,nameMl,scientificName,floorPricePaisePerKg,exportEligible\nSPC-PILOT-01,POM,Silver Pomfret,ആവോലി,Pampus argenteus,68000,true',
  licences:
    'licenceId,auctioneerUserId,auctioneerName,licenceNo,validFrom,validUntil\nLIC-PILOT-01,USR-AUCT-01,Suresh Nair,KL-AUCT-2026-99,2026-01-01,2026-12-31',
};

export const MasterdataCsvPanel: React.FC<{
  data: BootstrapData;
  token: string;
  initialFormTab?: ClerkFormTab | undefined;
  onRefresh: () => Promise<void>;
}> = ({ data, token, initialFormTab, onRefresh }) => {
  const { t } = useI18n();
  const [formTab, setFormTab] = useState<ClerkFormTab>(initialFormTab ?? 'fisherman');
  const [entityType, setEntityType] = useState<MasterdataEntityType>('species');
  const [csvText, setCsvText] = useState<string>(SAMPLE_CSV_TEMPLATES.species);
  const [csvOpen, setCsvOpen] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [result, setResult] = useState<CsvImportResponse | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    if (initialFormTab) setFormTab(initialFormTab);
  }, [initialFormTab]);

  const handleEntityChange = (next: MasterdataEntityType): void => {
    setEntityType(next);
    setCsvText(SAMPLE_CSV_TEMPLATES[next]);
    setResult(null);
    setErrorMsg(null);
  };

  const runImport = async (dryRun: boolean): Promise<void> => {
    setSubmitting(true);
    setErrorMsg(null);
    try {
      const res = await apiRequest<CsvImportResponse>(
        `/api/v1/masterdata/import/${entityType}`,
        {
          method: 'POST',
          token,
          body: { csvText, dryRun },
        }
      );
      setResult(res);
      if (res.committed) {
        await onRefresh();
      }
    } catch (err: unknown) {
      setErrorMsg(err instanceof Error ? err.message : 'Masterdata CSV import failed');
    } finally {
      setSubmitting(false);
    }
  };

  const missingSetupCount = [
    data.fishermen.length,
    data.vessels.length,
    data.species.length,
    data.buyers.length,
  ].filter((n) => n === 0).length;

  return (
    <div className="flex flex-col gap-5" data-testid="masterdata-csv-panel">
      {missingSetupCount > 0 && (
        <div className="p-3.5 rounded-[var(--radius-control)] border cue-surface-amber cue-stripe-amber flex flex-wrap items-center justify-between gap-2 text-xs">
          <div>
            <span className="font-bold">Harbour Setup Progress ({4 - missingSetupCount}/4 ready): </span>
            <span>Register fishermen, boats, catch species, and wholesale buyers below—or tap any Amber card to jump straight to that step.</span>
          </div>
          <span className="px-2 py-0.5 rounded-[var(--radius-chip)] border text-[11px] font-semibold cue-surface-amber shrink-0">
            {missingSetupCount} step{missingSetupCount === 1 ? '' : 's'} left
          </span>
        </div>
      )}

      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3">
        {(
          [
            { label: 'Fishermen', count: data.fishermen.length, required: true, tab: 'fisherman' },
            { label: 'Vessels', count: data.vessels.length, required: true, tab: 'vessel' },
            { label: 'Species', count: data.species.length, required: true, tab: 'species' },
            { label: 'Buyers', count: data.buyers.length, required: true, tab: 'buyer' },
            { label: 'Licences', count: data.licences.length, required: false, tab: 'licence' },
            { label: 'Accounts', count: data.accounts.length, required: false, tab: null },
          ] as const
        ).map((item) => {
          const cueClass =
            item.count > 0
              ? 'cue-stripe-aqua'
              : item.required
                ? 'cue-stripe-amber'
                : 'cue-stripe-navy';
          const isActive = item.tab !== null && formTab === item.tab;
          if (!item.tab) {
            return (
              <div
                key={item.label}
                className={`p-3 rounded-[var(--radius-card)] bg-[var(--bg-surface)] border border-[var(--border-hair)] ${cueClass}`}
              >
                <div className="text-xs text-[var(--text-secondary)] font-semibold">
                  {item.label}
                </div>
                <div className="text-lg font-bold font-mono-code tabular-nums text-[var(--text-primary)] mt-0.5">
                  {item.count}
                </div>
              </div>
            );
          }
          const targetTab = item.tab;
          return (
            <button
              key={item.label}
              type="button"
              onClick={() => setFormTab(targetTab)}
              className={`harbour-press p-3 rounded-[var(--radius-card)] bg-[var(--bg-surface)] border text-left cursor-pointer transition-colors ${cueClass} ${
                isActive ? 'ring-2 ring-[var(--brand)]/45 border-[var(--brand)]' : 'border-[var(--border-hair)]'
              }`}
            >
              <div className="flex items-center justify-between gap-1 text-xs text-[var(--text-secondary)] font-semibold">
                <span>{item.label}</span>
                {item.required && item.count === 0 && (
                  <span className="w-2 h-2 rounded-full cue-dot-amber" aria-label="Setup needed" />
                )}
              </div>
              <div className="text-lg font-bold font-mono-code tabular-nums text-[var(--text-primary)] mt-0.5">
                {item.count}
              </div>
            </button>
          );
        })}
      </div>

      <ClerkMasterdataForms
        data={data}
        token={token}
        initialTab={formTab}
        onTabChange={setFormTab}
        onRefresh={onRefresh}
      />

      <Disclosure
        open={csvOpen || Boolean(result) || Boolean(errorMsg)}
        onToggle={() => setCsvOpen((prev) => !prev)}
        title={t('actions.importMasterdata')}
        summary="Dry-run & atomic CSV import for bulk species, buyers, vessels, or fishermen"
        testId="masterdata-csv-disclosure"
      >
        <div className="flex flex-col gap-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-xs text-[var(--text-secondary)]">
              Validate GSTIN, E.164 phone numbers, formula-injection safety, and licence rules before atomic commit.
            </p>
            <Button
              variant="outline"
              size="sm"
              icon={<FileSpreadsheet className="w-3.5 h-3.5" />}
              onClick={() => {
                setCsvText(SAMPLE_CSV_TEMPLATES[entityType]);
                setResult(null);
                setErrorMsg(null);
              }}
            >
              Load Sample CSV
            </Button>
          </div>
          {errorMsg && (
            <Toast
              tone="danger"
              title="Import Error"
              message={errorMsg}
              onDismiss={() => setErrorMsg(null)}
            />
          )}

          <div className="max-w-sm">
            <Select
              label="Target Masterdata Registry"
              value={entityType}
              onChange={(e) => handleEntityChange(e.target.value as MasterdataEntityType)}
              options={[
                { value: 'species', label: 'Species & Floor Prices' },
                { value: 'buyers', label: 'Wholesale Buyers & Credit Limits' },
                { value: 'vessels', label: 'Fishing Vessels & Loan Ties' },
                { value: 'fishermen', label: 'Fishermen & Ledger Accounts' },
                { value: 'coop-societies', label: 'Primary Co-op Societies' },
                { value: 'licences', label: 'Auctioneer Licences' },
              ]}
            />
          </div>

          <div className="flex flex-col gap-1.5">
            <label
              htmlFor="masterdata-csv-input"
              className="text-xs font-semibold text-[var(--text-secondary)]"
            >
              CSV Payload (Header + Rows)
            </label>
            <textarea
              id="masterdata-csv-input"
              rows={5}
              value={csvText}
              onChange={(e) => setCsvText(e.target.value)}
              className="w-full p-3 rounded-[var(--radius-control)] bg-[var(--bg-sunken)] border border-[var(--border-strong)] text-xs font-mono-code text-[var(--text-primary)] focus:outline-none focus:ring-1 focus:ring-[var(--brand)]"
            />
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            <Button
              variant="secondary"
              loading={submitting}
              icon={<CheckCircle2 className="w-4 h-4" />}
              onClick={() => void runImport(true)}
            >
              {t('actions.dryRunValidate')}
            </Button>
            <Button
              variant="primary"
              loading={submitting}
              icon={<Upload className="w-4 h-4" />}
              onClick={() => void runImport(false)}
            >
              {t('actions.atomicCommit')}
            </Button>
          </div>

          {submitting && (
            <SkeletonCard
              showHeader={false}
              testId="csv-import-skeleton"
              label="Validating masterdata CSV rows…"
            >
              <SkeletonList items={3} variant="compact" surface="sunken" />
            </SkeletonCard>
          )}

          {!submitting && result && (
            <div
              data-testid="csv-import-result"
              className="p-4 rounded-[var(--radius-card)] bg-[var(--bg-sunken)] border border-[var(--border-hair)] flex flex-col gap-3"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="text-sm font-semibold text-[var(--text-primary)]">
                  {result.entityType} · {result.validRows}/{result.totalRows} valid rows
                </div>
                <Badge
                  tone={
                    result.errors.length > 0
                      ? 'danger'
                      : result.committed
                      ? 'ok'
                      : 'info'
                  }
                  label={
                    result.errors.length > 0
                      ? `${result.errors.length} ERRORS`
                      : result.committed
                      ? 'ATOMICALLY COMMITTED'
                      : 'DRY-RUN VALID'
                  }
                />
              </div>

              {result.errors.length > 0 && (
                <ul className="space-y-1 text-xs text-[var(--danger)]">
                  {result.errors.map((err, idx) => (
                    <li key={idx} className="flex items-center gap-1.5 font-mono-code">
                      <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                      <span>
                        Row {err.row} [{err.field}]: {err.message}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </div>
      </Disclosure>
    </div>
  );
};
