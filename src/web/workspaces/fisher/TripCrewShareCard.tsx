import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Calculator, Copy, Check, MessageSquare, Users, AlertTriangle, Save } from 'lucide-react';
import { Button, Card, Input } from '@web/ui/index.tsx';
import { apiRequest, formatInrFromPaise } from '@web/lib/api.ts';
import {
  buildCrewWhatsAppSlipText,
  computeTripCrewSettlement,
} from '@web/lib/trip-settlement.ts';
import { buildWhatsAppShareUrl } from '@web/lib/escpos-receipt.ts';
import { useI18n } from '@web/i18n/index.tsx';
import type { Role } from '@shared/contracts/rbac.ts';

export interface SavedTripSettlementItem {
  readonly trip_settlement_id: string;
  readonly vessel_id: string;
  readonly trip_date: string;
  readonly net_proceeds_paise: string;
  readonly total_expenses_paise: string;
  readonly crew_count: number;
  readonly boat_owner_net_paise: string;
  readonly per_crew_share_paise: string;
  readonly crewRemainderPaise?: string;
  readonly created_at: string;
}

export interface TripCrewShareCardProps {
  readonly harbourName: string;
  readonly vesselId?: string | undefined;
  readonly vesselName: string;
  readonly fishermanName: string;
  readonly netAuctionProceedsPaise: bigint;
  readonly userRole?: Role | null | undefined;
  readonly onPerCrewShareChange?: (perCrewSharePaise: bigint) => void;
}

export const TripCrewShareCard: React.FC<TripCrewShareCardProps> = ({
  harbourName,
  vesselId,
  vesselName,
  fishermanName,
  netAuctionProceedsPaise,
  userRole = null,
  onPerCrewShareChange,
}) => {
  const { locale } = useI18n();
  const canPersistTrip = userRole === 'HARBOUR_ADMIN' || userRole === 'ACCOUNTANT';
  const [dieselRupees, setDieselRupees] = useState('14500');
  const [iceRupees, setIceRupees] = useState('3200');
  const [harbourFeesRupees, setHarbourFeesRupees] = useState('800');
  const [provisionsRupees, setProvisionsRupees] = useState('2500');
  const [boatSharePct, setBoatSharePct] = useState('50');
  const [crewCount, setCrewCount] = useState('6');
  const [copiedSlip, setCopiedSlip] = useState(false);
  const [savingTrip, setSavingTrip] = useState(false);
  const [saveFeedback, setSaveFeedback] = useState<string | null>(null);
  const [savedTrips, setSavedTrips] = useState<ReadonlyArray<SavedTripSettlementItem>>([]);
  const idempKeyRef = useRef<string>('');
  const makeIdempKey = (): string =>
    `trp-${vesselId ?? 'v'}-${typeof crypto !== 'undefined' && 'randomUUID' in crypto ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`}`;

  useEffect(() => {
    let active = true;
    void apiRequest<{ items: SavedTripSettlementItem[] }>('/api/v1/trip-settlements')
      .then((res) => {
        if (active && Array.isArray(res.items)) {
          setSavedTrips(res.items);
        }
      })
      .catch((err: unknown) => {
        void err;
      });
    return () => {
      active = false;
    };
  }, [vesselId]);

  const parsedCrewCount = Math.max(1, Math.min(60, Math.round(Number(crewCount) || 1)));

  const breakdown = useMemo(
    () =>
      computeTripCrewSettlement({
        netAuctionProceedsPaise,
        dieselRupees: Number(dieselRupees) || 0,
        iceRupees: Number(iceRupees) || 0,
        harbourFeesRupees: Number(harbourFeesRupees) || 0,
        provisionsRupees: Number(provisionsRupees) || 0,
        boatSharePct: Number(boatSharePct) || 50,
        crewCount: parsedCrewCount,
      }),
    [
      netAuctionProceedsPaise,
      dieselRupees,
      iceRupees,
      harbourFeesRupees,
      provisionsRupees,
      boatSharePct,
      parsedCrewCount,
    ]
  );

  useEffect(() => {
    onPerCrewShareChange?.(breakdown.perCrewSharePaise);
  }, [breakdown.perCrewSharePaise, onPerCrewShareChange]);

  const whatsAppText = useMemo(
    () =>
      buildCrewWhatsAppSlipText({
        harbourName,
        vesselName,
        fishermanName,
        crewCount: parsedCrewCount,
        breakdown,
        locale,
      }),
    [harbourName, vesselName, fishermanName, parsedCrewCount, breakdown, locale]
  );

  const whatsAppUrl = useMemo(() => buildWhatsAppShareUrl(whatsAppText), [whatsAppText]);

  const handleCopyCrewSlip = async (): Promise<void> => {
    try {
      await navigator.clipboard.writeText(whatsAppText);
      setCopiedSlip(true);
      setTimeout(() => setCopiedSlip(false), 2500);
    } catch {
      setCopiedSlip(false);
    }
  };

  useEffect(() => {
    idempKeyRef.current = '';
  }, [vesselId, dieselRupees, iceRupees, harbourFeesRupees, provisionsRupees, boatSharePct, crewCount, netAuctionProceedsPaise]);

  const handleSaveTripLedger = async (): Promise<void> => {
    if (!vesselId || !canPersistTrip) return;
    setSavingTrip(true);
    setSaveFeedback(null);
    try {
      if (!idempKeyRef.current) {
        idempKeyRef.current = makeIdempKey();
      }
      const toPaise = (val: string) => String(Math.max(0, Math.round((Number(val) || 0) * 100)));
      const saved = await apiRequest<SavedTripSettlementItem>('/api/v1/trip-settlements', {
        method: 'POST',
        idempotencyKey: idempKeyRef.current,
        body: {
          vesselId,
          tripDate: new Date().toISOString().slice(0, 10),
          netProceedsPaise: netAuctionProceedsPaise.toString(),
          dieselPaise: toPaise(dieselRupees),
          icePaise: toPaise(iceRupees),
          harbourFeesPaise: toPaise(harbourFeesRupees),
          provisionsPaise: toPaise(provisionsRupees),
          boatSharePct: breakdown.boatSharePct,
          crewCount: parsedCrewCount,
        },
      });
      idempKeyRef.current = '';
      setSavedTrips((prev) => [saved, ...prev.filter((r) => r.trip_settlement_id !== saved.trip_settlement_id)]);
      setSaveFeedback(`Saved trip ${saved.trip_settlement_id} to ledger`);
    } catch (err) {
      setSaveFeedback(err instanceof Error ? err.message : 'Unable to save trip settlement');
    } finally {
      setSavingTrip(false);
    }
  };

  return (
    <Card
      title='Boat Trip Economics & Crew Share ("Panku")'
      subtitle="Deduct diesel, ice, harbour fees, and crew batta from your 95% net proceeds to compute exact per-crewman share"
      actions={
        <span className="text-xs font-mono-code text-[var(--text-muted)] inline-flex items-center gap-1">
          <Users className="w-3.5 h-3.5 text-[var(--brand)]" />
          {parsedCrewCount} crew · {breakdown.boatSharePct}/{breakdown.crewPoolPct} split
        </span>
      }
    >
      <div data-testid="fisher-trip-panku-card" className="flex flex-col gap-4">
        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3">
          <Input
            label="Diesel (₹)"
            type="number"
            min={0}
            mono
            data-testid="panku-diesel-input"
            value={dieselRupees}
            onChange={(e) => setDieselRupees(e.target.value)}
          />
          <Input
            label="Ice Blocks (₹)"
            type="number"
            min={0}
            mono
            data-testid="panku-ice-input"
            value={iceRupees}
            onChange={(e) => setIceRupees(e.target.value)}
          />
          <Input
            label="Harbour Fees (₹)"
            type="number"
            min={0}
            mono
            value={harbourFeesRupees}
            onChange={(e) => setHarbourFeesRupees(e.target.value)}
          />
          <Input
            label="Provisions / Batta (₹)"
            type="number"
            min={0}
            mono
            value={provisionsRupees}
            onChange={(e) => setProvisionsRupees(e.target.value)}
          />
          <Input
            label="Boat Share (%)"
            type="number"
            min={0}
            max={100}
            mono
            value={boatSharePct}
            onChange={(e) => setBoatSharePct(e.target.value)}
          />
          <Input
            label="Active Crew"
            type="number"
            min={1}
            max={60}
            mono
            data-testid="panku-crew-input"
            value={crewCount}
            onChange={(e) => setCrewCount(e.target.value)}
          />
        </div>

        {breakdown.isLossTrip && (
          <div className="flex items-center gap-2 text-xs font-semibold text-[var(--warning)] bg-[var(--warning-bg)] rounded-[var(--radius-control)] px-3.5 py-2.5">
            <AlertTriangle className="w-4 h-4 shrink-0" />
            <span>
              Trip expenses exceed net auction proceeds by{' '}
              <strong className="tabular-nums">
                {formatInrFromPaise(-breakdown.distributablePaise)}
              </strong>
              . No crew share distributable on this trip.
            </span>
          </div>
        )}

        <div className="grid grid-cols-2 lg:grid-cols-5 gap-3 rounded-[var(--radius-panel)] bg-[var(--bg-sunken)]/70 border border-[var(--border-hair)] p-4">
          <div>
            <div className="text-[11px] font-medium text-[var(--text-muted)]">95% Net Proceeds</div>
            <div className="mt-0.5 text-sm sm:text-base font-bold tabular-nums text-[var(--text-primary)]">
              {formatInrFromPaise(breakdown.netAuctionProceedsPaise)}
            </div>
          </div>
          <div>
            <div className="text-[11px] font-medium text-[var(--text-muted)]">Total Trip Expenses</div>
            <div className="mt-0.5 text-sm sm:text-base font-bold tabular-nums text-[var(--text-secondary)]">
              -{formatInrFromPaise(breakdown.totalExpensesPaise)}
            </div>
          </div>
          <div>
            <div className="text-[11px] font-medium text-[var(--text-muted)]">
              Boat Owner Net ({breakdown.boatSharePct}%)
            </div>
            <div className="mt-0.5 text-sm sm:text-base font-bold tabular-nums text-[var(--text-primary)]">
              {formatInrFromPaise(breakdown.boatOwnerNetPaise)}
            </div>
          </div>
          <div>
            <div className="text-[11px] font-medium text-[var(--text-muted)]">
              Crew Pool ({breakdown.crewPoolPct}%)
            </div>
            <div className="mt-0.5 text-sm sm:text-base font-bold tabular-nums text-[var(--text-primary)]">
              {formatInrFromPaise(breakdown.crewPoolPaise)}
            </div>
          </div>
          <div className="col-span-2 lg:col-span-1 rounded-[var(--radius-control)] bg-[var(--brand-soft)] border border-[var(--navy-200)] px-3 py-2">
            <div className="text-[11px] font-semibold text-[var(--brand-soft-fg)] flex items-center gap-1">
              <Calculator className="w-3.5 h-3.5 shrink-0" />
              <span>Per Crewman ("Panku")</span>
            </div>
            <div
              data-testid="fisher-per-crew-share"
              className="mt-0.5 text-lg sm:text-xl font-bold tabular-nums text-[var(--brand)]"
            >
              {formatInrFromPaise(breakdown.perCrewSharePaise)}
            </div>
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
          <p className="text-xs text-[var(--text-muted)]">
            {breakdown.roundingRemainderPaise > 0n
              ? `Exact paise conservation · ${formatInrFromPaise(breakdown.roundingRemainderPaise)} crew remainder added to boat owner net.`
              : 'Exact paise division · zero rounding discrepancy across crew.'}
            {!canPersistTrip && (
              <span className="ml-1.5 text-[var(--text-secondary)]">
                (Read-only estimator — Harbour Admin or Accountant records official trip settlements.)
              </span>
            )}
          </p>
          <div className="flex flex-wrap items-center gap-2">
            {vesselId && canPersistTrip && (
              <Button
                variant="primary"
                size="sm"
                data-testid="save-trip-ledger-btn"
                loading={savingTrip}
                icon={<Save className="w-3.5 h-3.5" />}
                onClick={() => void handleSaveTripLedger()}
              >
                Save Trip Ledger
              </Button>
            )}
            <a
              href={whatsAppUrl}
              target="_blank"
              rel="noopener noreferrer"
              data-testid="crew-whatsapp-share-link"
              className="harbour-press h-9 px-4 rounded-[var(--radius-control)] bg-[var(--brand)] text-[var(--brand-fg)] hover:bg-[var(--brand-hover)] shadow-[var(--shadow-cta)] inline-flex items-center gap-1.5 text-xs font-semibold transition-colors"
            >
              <MessageSquare className="w-3.5 h-3.5" />
              Share Crew Slip on WhatsApp ({locale === 'ml' ? 'മലയാളം' : 'EN'})
            </a>
            <Button
              variant="outline"
              size="sm"
              data-testid="crew-copy-slip-btn"
              icon={copiedSlip ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
              onClick={() => void handleCopyCrewSlip()}
            >
              {copiedSlip ? 'Crew Slip Copied' : 'Copy Crew Slip'}
            </Button>
          </div>
        </div>

        {saveFeedback && (
          <div
            data-testid="trip-ledger-feedback"
            className="text-xs font-medium text-[var(--brand)] bg-[var(--brand-soft)] border border-[var(--navy-200)] rounded-[var(--radius-control)] px-3 py-2"
          >
            {saveFeedback}
          </div>
        )}

        {savedTrips.length > 0 && (
          <div
            data-testid="saved-trip-ledger-list"
            className="rounded-[var(--radius-panel)] border border-[var(--border-hair)] bg-[var(--bg-surface)] px-3.5 py-2.5"
          >
            <div className="text-[11px] font-semibold uppercase tracking-wide text-[var(--text-muted)] mb-2">
              Persisted Boat Trip Ledger ({savedTrips.length})
            </div>
            <ul className="divide-y divide-[var(--border-hair)]">
              {savedTrips.slice(0, 5).map((trip) => (
                <li
                  key={trip.trip_settlement_id}
                  className="py-2 flex flex-wrap items-center justify-between gap-2 text-xs"
                >
                  <span className="font-mono-code font-semibold text-[var(--text-primary)]">
                    {trip.trip_settlement_id} · {trip.trip_date}
                  </span>
                  <span className="text-[var(--text-secondary)] tabular-nums">
                    Expenses: {formatInrFromPaise(trip.total_expenses_paise)} · {trip.crew_count} crew
                    {trip.crewRemainderPaise && BigInt(trip.crewRemainderPaise) > 0n
                      ? ` · Rem: ${formatInrFromPaise(trip.crewRemainderPaise)}`
                      : ''}
                  </span>
                  <span className="font-mono-code font-bold text-[var(--brand)] tabular-nums">
                    Panku: {formatInrFromPaise(trip.per_crew_share_paise)} / crew
                  </span>
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>
    </Card>
  );
};
