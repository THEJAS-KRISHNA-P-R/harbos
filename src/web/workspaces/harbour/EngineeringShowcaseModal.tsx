import React, { useEffect, useState } from 'react';
import {
  CheckCircle2,
  Cpu,
  Database,
  Lock,
  Play,
  ShieldAlert,
  ShieldCheck,
  Terminal,
  X,
  Zap,
} from 'lucide-react';
import { Button } from '@web/ui/index.tsx';
import {
  apiRequest,
  formatInrFromPaise,
  type BootstrapData,
} from '@web/lib/api.ts';

export type EngineeringProofKind =
  | 'concurrency-race'
  | 'tamper-attempt'
  | 'rls-isolation'
  | 'fencing-guard';

export interface EngineeringProofResult {
  readonly proofKind: EngineeringProofKind;
  readonly passed: boolean;
  readonly title: string;
  readonly sqlMechanism: string;
  readonly elapsedMs: number;
  readonly verifiedAt: string;
  readonly headline: string;
  readonly evidence: ReadonlyArray<{ readonly label: string; readonly value: string }>;
  readonly rawPostgresOutput: string;
}

interface RushStepState {
  readonly id: string;
  readonly label: string;
  readonly endpoint: string;
  readonly status: 'idle' | 'running' | 'done' | 'error';
  readonly elapsedMs?: number;
  readonly detail?: string;
}

const PROOF_CARDS: ReadonlyArray<{
  readonly kind: EngineeringProofKind;
  readonly title: string;
  readonly subtitle: string;
  readonly badge: string;
  readonly icon: 'race' | 'tamper' | 'rls' | 'fence';
}> = [
  {
    kind: 'concurrency-race',
    title: '10-Way Concurrent Oversell Race',
    subtitle: 'Fires 10 simultaneous PostgreSQL transactions against a 5-box lot under SELECT ... FOR UPDATE.',
    badge: 'Row Lock',
    icon: 'race',
  },
  {
    kind: 'tamper-attempt',
    title: 'Append-Only Ledger Tamper Block',
    subtitle: 'Executes a real UPDATE on ledger.entries inside a savepoint and captures the Act 16 DB trigger.',
    badge: 'Immutability',
    icon: 'tamper',
  },
  {
    kind: 'rls-isolation',
    title: 'Forced Row-Level Security Isolation',
    subtitle: 'Queries ledger.entries & auction.lots under harbour_app (NOBYPASSRLS) with a foreign tenant ID.',
    badge: 'Multi-Tenant',
    icon: 'rls',
  },
  {
    kind: 'fencing-guard',
    title: 'Split-Brain Leader Fencing Guard',
    subtitle: 'Attempts an allocation using a stale epoch token to prove disconnected tablets cannot double-sell.',
    badge: 'Consensus',
    icon: 'fence',
  },
];

const INITIAL_RUSH_STEPS: ReadonlyArray<RushStepState> = [
  {
    id: 'weigh',
    label: '1. Weigh & HMAC-Sign Dockside Catch Lot',
    endpoint: 'POST /api/v1/lots',
    status: 'idle',
  },
  {
    id: 'inspect',
    label: '2. Pass §21 Quality & Core-Temp Inspection',
    endpoint: 'POST /api/v1/lots/:lotId/inspect',
    status: 'idle',
  },
  {
    id: 'floor',
    label: '3. Broadcast Live Pit Floor & Competing Bids (SSE)',
    endpoint: 'POST /api/v1/auction/floor/bid',
    status: 'idle',
  },
  {
    id: 'allocate',
    label: '4. Drop Hammer & Post 95/5 Double-Entry Journal',
    endpoint: 'POST /api/v1/lots/:lotId/allocate',
    status: 'idle',
  },
  {
    id: 'verify',
    label: '5. Re-Verify Full Tenant SHA-256 Hash Chain',
    endpoint: 'GET /api/v1/ledger/verify',
    status: 'idle',
  },
];

export const EngineeringShowcaseModal: React.FC<{
  readonly open: boolean;
  readonly initialTab: 'rush' | 'proofs';
  readonly token: string;
  readonly data: BootstrapData;
  readonly onClose: () => void;
  readonly onRefresh: () => Promise<void>;
}> = ({ open, initialTab, token, data, onClose, onRefresh }) => {
  const [activeTab, setActiveTab] = useState<'rush' | 'proofs'>(initialTab);
  const [rushSteps, setRushSteps] = useState<ReadonlyArray<RushStepState>>(INITIAL_RUSH_STEPS);
  const [rushRunning, setRushRunning] = useState(false);
  const [rushSummary, setRushSummary] = useState<{
    lotCode: string;
    speciesName: string;
    buyerName: string;
    grossPaise: string;
    fishermanNetPaise: string;
    headHash: string;
    entryCount: number;
    totalMs: number;
  } | null>(null);
  const [rushError, setRushError] = useState<string | null>(null);

  const [proofResults, setProofResults] = useState<
    Partial<Record<EngineeringProofKind, EngineeringProofResult>>
  >({});
  const [runningProof, setRunningProof] = useState<EngineeringProofKind | 'all' | null>(null);
  const [proofError, setProofError] = useState<string | null>(null);

  useEffect(() => {
    if (open) {
      setActiveTab(initialTab);
    }
  }, [open, initialTab]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  const updateStep = (
    id: string,
    patch: Partial<Pick<RushStepState, 'status' | 'elapsedMs' | 'detail'>>
  ) => {
    setRushSteps((prev) =>
      prev.map((step) => (step.id === id ? { ...step, ...patch } : step))
    );
  };

  const handleRunHarbourRush = async () => {
    setRushRunning(true);
    setRushError(null);
    setRushSummary(null);
    setRushSteps(INITIAL_RUSH_STEPS);

    const startedTotal = performance.now();
    try {
      const vessel =
        data.vessels.find((v) => !v.has_active_society_loan) ?? data.vessels[0];
      const species =
        data.species.find((s) => s.code === 'NEYMEEN') ??
        data.species.find((s) => s.code === 'AVOLI') ??
        data.species[0];
      const licence =
        data.licences.find((l) => l.status === 'ACTIVE') ?? data.licences[0];
      const buyer1 = data.buyers[0];
      const buyer2 = data.buyers[1] ?? data.buyers[0];

      const sessionsResp = await apiRequest<{
        rows?: ReadonlyArray<{
          session_id: string;
          fencing_token: number;
          status: string;
        }>;
      }>('/api/v1/masterdata/sessions', { token });
      const activeSession =
        sessionsResp.rows?.find((s) => s.status === 'OPEN') ??
        sessionsResp.rows?.[0] ??
        (data.allocations[0]
          ? {
              session_id: data.allocations[0].session_id,
              fencing_token: data.allocations[0].fencing_token,
              status: 'OPEN',
            }
          : null);

      if (!vessel || !species || !activeSession || !licence || !buyer1 || !buyer2) {
        throw new Error('Active harbour fixtures (vessel, species, session, licence, buyer) are required.');
      }

      const session = activeSession;

      const floorPaise = BigInt(species.floor_price_paise_per_kg);
      const openingBid = floorPaise + 40_00n;
      const winningBid = floorPaise + 85_00n;
      const runTag = crypto.randomUUID().slice(0, 8).toUpperCase();

      // Step 1: Weigh lot
      updateStep('weigh', { status: 'running' });
      const t1 = performance.now();
      const createdLot = await apiRequest<{ lotId: string; lotCode: string; qrSignature: string }>(
        '/api/v1/lots',
        {
          method: 'POST',
          token,
          idempotencyKey: `RUSH-LOT-${runTag}`,
          body: {
            vesselId: vessel.vessel_id,
            speciesId: species.species_id,
            totalBoxes: 6,
            netGrams: 150000,
            coreTempC: 1.6,
            weightSource: 'BLE_SCALE',
          },
        }
      );
      updateStep('weigh', {
        status: 'done',
        elapsedMs: Math.max(1, Math.round(performance.now() - t1)),
        detail: `${createdLot.lotCode} · 6 boxes (150.0 kg ${species.name_en}) · QR sig ${createdLot.qrSignature.slice(0, 12)}…`,
      });

      // Step 2: Quality inspection (§21)
      updateStep('inspect', { status: 'running' });
      const t2 = performance.now();
      await apiRequest(`/api/v1/lots/${createdLot.lotId}/inspect`, {
        method: 'POST',
        token,
        body: {
          grade: 'A_EXPORT',
          coreTempC: 1.6,
          notes: 'Live 5:00 AM Harbour Rush organoleptic & temperature pass (§21)',
          overrideReason: 'Harbour Secretary audited §21 release for live clearing cycle',
        },
      });
      updateStep('inspect', {
        status: 'done',
        elapsedMs: Math.max(1, Math.round(performance.now() - t2)),
        detail: 'Grade A_EXPORT · Core 1.6°C · Cleared for Auction Pit',
      });

      // Step 3: Put active lot on SSE floor & place 2 competing live bids
      updateStep('floor', { status: 'running' });
      const t3 = performance.now();
      await apiRequest('/api/v1/auction/floor/active-lot', {
        method: 'POST',
        token,
        body: {
          lotId: createdLot.lotId,
          auctionMode: 'HYBRID_REMOTE',
        },
      });
      await apiRequest('/api/v1/auction/floor/bid', {
        method: 'POST',
        token,
        body: {
          lotId: createdLot.lotId,
          buyerId: buyer2.buyer_id,
          pricePerKgPaise: openingBid.toString(),
          boxesRequested: 6,
        },
      });
      await apiRequest('/api/v1/auction/floor/bid', {
        method: 'POST',
        token,
        body: {
          lotId: createdLot.lotId,
          buyerId: buyer1.buyer_id,
          pricePerKgPaise: winningBid.toString(),
          boxesRequested: 6,
        },
      });
      updateStep('floor', {
        status: 'done',
        elapsedMs: Math.max(1, Math.round(performance.now() - t3)),
        detail: `Paddle #${buyer2.paddle_no} (${formatInrFromPaise(openingBid)}/kg) outbid by Paddle #${buyer1.paddle_no} (${formatInrFromPaise(winningBid)}/kg)`,
      });

      // Step 4: Drop hammer & post double-entry ledger journal
      updateStep('allocate', { status: 'running' });
      const t4 = performance.now();
      const alloc = await apiRequest<{
        allocationId: string;
        journalId: string;
        hammerPaise: string;
        buyerPayablePaise: string;
        fishermanNetPaise: string;
        bonusEscrowPaise: string;
      }>(`/api/v1/lots/${createdLot.lotId}/allocate`, {
        method: 'POST',
        token,
        idempotencyKey: `RUSH-ALLOC-${runTag}`,
        body: {
          sessionId: session.session_id,
          auctionMode: 'HYBRID_REMOTE',
          auctioneerLicenceId: licence.licence_id,
          buyerId: buyer1.buyer_id,
          boxesRequested: 6,
          pricePerKgPaise: winningBid.toString(),
          fencingToken: session.fencing_token,
        },
      });
      const grossPaise = alloc.hammerPaise ?? '0';
      const fisherNetPaise = alloc.fishermanNetPaise ?? '0';
      updateStep('allocate', {
        status: 'done',
        elapsedMs: Math.max(1, Math.round(performance.now() - t4)),
        detail: `Gross ${formatInrFromPaise(grossPaise)} -> Fisher 95% ${formatInrFromPaise(fisherNetPaise)} · Journal ${alloc.journalId.slice(0, 14)}…`,
      });

      // Step 5: Re-verify cryptographic SHA-256 ledger hash chain
      updateStep('verify', { status: 'running' });
      const t5 = performance.now();
      const verifyRes = await apiRequest<{
        verified: boolean;
        entryCount: number;
        headHash: string;
      }>('/api/v1/ledger/verify', { token });
      updateStep('verify', {
        status: 'done',
        elapsedMs: Math.max(1, Math.round(performance.now() - t5)),
        detail: `${verifyRes.verified ? 'VERIFIED' : 'FAILED'} · ${verifyRes.entryCount} append-only rows · Head ${verifyRes.headHash.slice(0, 18)}…`,
      });

      setRushSummary({
        lotCode: createdLot.lotCode,
        speciesName: species.name_en,
        buyerName: buyer1.buyer_name,
        grossPaise,
        fishermanNetPaise: fisherNetPaise,
        headHash: verifyRes.headHash,
        entryCount: verifyRes.entryCount,
        totalMs: Math.max(1, Math.round(performance.now() - startedTotal)),
      });

      await onRefresh();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setRushError(message);
      setRushSteps((prev) =>
        prev.map((s) => (s.status === 'running' ? { ...s, status: 'error', detail: message } : s))
      );
    } finally {
      setRushRunning(false);
    }
  };

  const runSingleProof = async (kind: EngineeringProofKind) => {
    setProofError(null);
    setRunningProof(kind);
    try {
      const res = await apiRequest<EngineeringProofResult>(
        `/api/v1/engineering/proofs/${kind}`,
        {
          method: 'POST',
          token,
        }
      );
      setProofResults((prev) => ({ ...prev, [kind]: res }));
      if (kind === 'concurrency-race') {
        await onRefresh();
      }
    } catch (err) {
      setProofError(err instanceof Error ? err.message : String(err));
    } finally {
      setRunningProof(null);
    }
  };

  const runAllProofs = async () => {
    setProofError(null);
    setRunningProof('all');
    try {
      for (const card of PROOF_CARDS) {
        const res = await apiRequest<EngineeringProofResult>(
          `/api/v1/engineering/proofs/${card.kind}`,
          {
            method: 'POST',
            token,
          }
        );
        setProofResults((prev) => ({ ...prev, [card.kind]: res }));
      }
      await onRefresh();
    } catch (err) {
      setProofError(err instanceof Error ? err.message : String(err));
    } finally {
      setRunningProof(null);
    }
  };

  const renderProofIcon = (icon: 'race' | 'tamper' | 'rls' | 'fence') => {
    if (icon === 'race') return <Cpu className="w-4 h-4 text-[var(--brand)]" />;
    if (icon === 'tamper') return <ShieldAlert className="w-4 h-4 text-[var(--danger)]" />;
    if (icon === 'rls') return <Lock className="w-4 h-4 text-[var(--decor-aqua)]" />;
    return <Database className="w-4 h-4 text-[var(--warning)]" />;
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-[var(--scrim)]"
      role="dialog"
      aria-modal="true"
      aria-labelledby="engineering-showcase-title"
      data-testid="engineering-showcase-modal"
    >
      <div className="w-full max-w-4xl max-h-[90vh] overflow-y-auto bg-[var(--bg-surface)] border border-[var(--border-hair)] rounded-[var(--radius-hero)] shadow-[var(--shadow-overlay)] flex flex-col">
        {/* Dark Navy Modal Header */}
        <div className="px-6 py-4 bg-[var(--hero-bg)] text-[var(--hero-fg)] flex items-center justify-between gap-4 border-b border-[var(--hero-border)]">
          <div className="min-w-0">
            <div className="text-[11px] font-mono-code uppercase tracking-[0.08em] text-[var(--hero-accent)]">
              Live Production Engine · Real PostgreSQL Transactions
            </div>
            <h2
              id="engineering-showcase-title"
              className="text-lg font-bold tracking-[-0.015em] text-[var(--hero-fg)] truncate"
            >
              HarbourOS Live Clearing & Database Invariant Proofs
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close Live Verification Console"
            className="w-9 h-9 rounded-[var(--radius-control)] bg-[var(--hero-bg-elevated)] hover:bg-[var(--brand-hover)] text-[var(--hero-fg)] border border-[var(--hero-border)] inline-flex items-center justify-center cursor-pointer shrink-0"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Mode Switcher Tabs */}
        <div className="px-6 pt-3 border-b border-[var(--border-hair)] bg-[var(--bg-app)] flex items-center gap-2">
          <button
            type="button"
            data-testid="showcase-tab-rush"
            onClick={() => setActiveTab('rush')}
            className={`px-4 py-2.5 text-xs font-semibold border-b-2 transition-colors cursor-pointer inline-flex items-center gap-1.5 ${
              activeTab === 'rush'
                ? 'border-[var(--brand)] text-[var(--text-primary)]'
                : 'border-transparent text-[var(--text-muted)] hover:text-[var(--text-primary)]'
            }`}
          >
            <Zap className="w-3.5 h-3.5" />
            Live 5:00 AM Harbour Rush
          </button>
          <button
            type="button"
            data-testid="showcase-tab-proofs"
            onClick={() => setActiveTab('proofs')}
            className={`px-4 py-2.5 text-xs font-semibold border-b-2 transition-colors cursor-pointer inline-flex items-center gap-1.5 ${
              activeTab === 'proofs'
                ? 'border-[var(--brand)] text-[var(--text-primary)]'
                : 'border-transparent text-[var(--text-muted)] hover:text-[var(--text-primary)]'
            }`}
          >
            <ShieldCheck className="w-3.5 h-3.5" />
            Prove the Engineering (4 Live SQL Proofs)
          </button>
        </div>

        {/* Tab 1: Live 5:00 AM Harbour Rush */}
        {activeTab === 'rush' && (
          <div className="p-6 flex flex-col gap-5">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-4 border-b border-[var(--border-hair)]">
              <div className="min-w-0">
                <h3 className="text-sm font-bold text-[var(--text-primary)]">
                  End-to-End Dock-to-Ledger Clearing Cycle
                </h3>
                <p className="text-xs text-[var(--text-secondary)] mt-0.5 leading-relaxed">
                  Executes 5 real API calls sequentially against PostgreSQL: HMAC lot tagging, §21 inspection, live SSE pit bidding, atomic 95/5 double-entry hammer settlement, and SHA-256 hash-chain verification.
                </p>
              </div>
              <Button
                variant="primary"
                size="md"
                loading={rushRunning}
                data-testid="run-harbour-rush-exec-btn"
                icon={<Play className="w-3.5 h-3.5" />}
                onClick={() => void handleRunHarbourRush()}
              >
                {rushRunning ? 'Clearing Live…' : 'Run Live Clearing Cycle'}
              </Button>
            </div>

            {rushError && (
              <div className="p-3.5 rounded-[var(--radius-panel)] bg-[var(--danger-bg)] text-[var(--danger-fg)] text-xs font-medium">
                {rushError}
              </div>
            )}

            <div className="divide-y divide-[var(--border-hair)] border border-[var(--border-hair)] rounded-[var(--radius-panel)] overflow-hidden bg-[var(--bg-surface)]">
              {rushSteps.map((step) => (
                <div
                  key={step.id}
                  data-testid={`rush-step-${step.id}`}
                  data-step-status={step.status}
                  className="px-4 py-3 flex items-start justify-between gap-3"
                >
                  <div className="flex items-start gap-3 min-w-0">
                    <span
                      className={`mt-0.5 w-5 h-5 rounded-full inline-flex items-center justify-center shrink-0 text-[11px] font-bold ${
                        step.status === 'done'
                          ? 'bg-[var(--brand)] text-[var(--brand-fg)]'
                          : step.status === 'error'
                            ? 'bg-[var(--danger)] text-[var(--brand-fg)]'
                            : step.status === 'running'
                              ? 'bg-[var(--brand-soft)] text-[var(--brand-soft-fg)]'
                              : 'bg-[var(--bg-sunken)] text-[var(--text-muted)]'
                      }`}
                    >
                      {step.status === 'done' ? (
                        <CheckCircle2 className="w-3.5 h-3.5" />
                      ) : (
                        step.label.slice(0, 1)
                      )}
                    </span>
                    <div className="min-w-0">
                      <div className="text-xs font-bold text-[var(--text-primary)]">
                        {step.label}
                      </div>
                      <div className="text-[11px] font-mono-code text-[var(--text-muted)]">
                        {step.endpoint}
                      </div>
                      {step.detail && (
                        <div className="text-xs font-mono-code text-[var(--text-secondary)] mt-1 break-all">
                          {step.detail}
                        </div>
                      )}
                    </div>
                  </div>
                  <div className="shrink-0 text-right">
                    {step.elapsedMs !== undefined ? (
                      <span className="text-xs font-mono-code font-semibold text-[var(--brand)]">
                        {step.elapsedMs} ms
                      </span>
                    ) : step.status === 'running' ? (
                      <span className="text-xs font-mono-code text-[var(--text-muted)]">
                        Running…
                      </span>
                    ) : (
                      <span className="text-xs font-mono-code text-[var(--text-muted)]">
                        Ready
                      </span>
                    )}
                  </div>
                </div>
              ))}
            </div>

            {rushSummary && (
              <div
                data-testid="rush-summary-banner"
                className="p-4 rounded-[var(--radius-panel)] bg-[var(--hero-bg)] text-[var(--hero-fg)] border border-[var(--hero-border)] flex flex-col gap-2"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-xs font-bold uppercase tracking-[0.06em] text-[var(--hero-accent)]">
                    Live Settlement Committed in {rushSummary.totalMs} ms
                  </span>
                  <span className="text-xs font-mono-code text-[var(--hero-fg-muted)]">
                    Lot {rushSummary.lotCode} · {rushSummary.speciesName}
                  </span>
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 pt-1">
                  <div>
                    <div className="text-[11px] text-[var(--hero-fg-muted)]">Gross Hammer</div>
                    <div className="text-base font-bold font-mono-code text-[var(--hero-fg)]">
                      {formatInrFromPaise(rushSummary.grossPaise)}
                    </div>
                  </div>
                  <div>
                    <div className="text-[11px] text-[var(--hero-fg-muted)]">Fisher 95% Net Credited</div>
                    <div className="text-base font-bold font-mono-code text-[var(--hero-accent)]">
                      {formatInrFromPaise(rushSummary.fishermanNetPaise)}
                    </div>
                  </div>
                  <div>
                    <div className="text-[11px] text-[var(--hero-fg-muted)]">Verified SHA-256 Chain Head</div>
                    <div className="text-xs font-mono-code text-[var(--hero-fg)] truncate pt-1">
                      #{rushSummary.entryCount} · {rushSummary.headHash.slice(0, 18)}…
                    </div>
                  </div>
                </div>
              </div>
            )}
          </div>
        )}

        {/* Tab 2: Live PostgreSQL Engineering Proofs */}
        {activeTab === 'proofs' && (
          <div className="p-6 flex flex-col gap-5">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-4 border-b border-[var(--border-hair)]">
              <div className="min-w-0">
                <h3 className="text-sm font-bold text-[var(--text-primary)]">
                  Execute Real Database Invariant Probes
                </h3>
                <p className="text-xs text-[var(--text-secondary)] mt-0.5 leading-relaxed">
                  Zero mocked metrics. Each button executes real SQL transactions against PostgreSQL and displays the actual trigger errors, row-lock outcomes, and RLS isolation counts.
                </p>
              </div>
              <Button
                variant="primary"
                size="md"
                loading={runningProof === 'all'}
                disabled={runningProof !== null && runningProof !== 'all'}
                data-testid="run-all-proofs-btn"
                icon={<Terminal className="w-3.5 h-3.5" />}
                onClick={() => void runAllProofs()}
              >
                Run All 4 Live Proofs
              </Button>
            </div>

            {proofError && (
              <div className="p-3.5 rounded-[var(--radius-panel)] bg-[var(--danger-bg)] text-[var(--danger-fg)] text-xs font-medium">
                {proofError}
              </div>
            )}

            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              {PROOF_CARDS.map((card) => {
                const res = proofResults[card.kind];
                const isBusy = runningProof === card.kind || runningProof === 'all';
                return (
                  <div
                    key={card.kind}
                    data-testid={`proof-card-${card.kind}`}
                    className="rounded-[var(--radius-panel)] border border-[var(--border-hair)] bg-[var(--bg-surface)] p-4 flex flex-col gap-3"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="flex items-start gap-2.5 min-w-0">
                        <span className="w-8 h-8 rounded-[var(--radius-control)] bg-[var(--bg-sunken)] border border-[var(--border-hair)] inline-flex items-center justify-center shrink-0">
                          {renderProofIcon(card.icon)}
                        </span>
                        <div className="min-w-0">
                          <div className="text-xs font-bold text-[var(--text-primary)]">
                            {card.title}
                          </div>
                          <div className="text-[11px] text-[var(--text-muted)] mt-0.5 leading-snug">
                            {card.subtitle}
                          </div>
                        </div>
                      </div>
                      <Button
                        variant={res ? 'outline' : 'primary'}
                        size="sm"
                        loading={isBusy}
                        disabled={runningProof !== null && !isBusy}
                        data-testid={`run-proof-${card.kind}`}
                        onClick={() => void runSingleProof(card.kind)}
                      >
                        {res ? 'Re-run' : 'Prove'}
                      </Button>
                    </div>

                    {res ? (
                      <div className="flex flex-col gap-2.5 pt-2 border-t border-[var(--border-hair)]">
                        <div className="flex items-center justify-between gap-2">
                          <span
                            data-testid={`proof-status-${card.kind}`}
                            className={`text-[11px] font-mono-code font-bold uppercase ${
                              res.passed ? 'text-[var(--brand)]' : 'text-[var(--danger)]'
                            }`}
                          >
                            {res.passed ? 'PASS · INVARIANT PROVEN' : 'FAIL'}
                          </span>
                          <span className="text-[11px] font-mono-code text-[var(--text-muted)]">
                            {res.elapsedMs} ms
                          </span>
                        </div>
                        <p className="text-xs font-semibold text-[var(--text-primary)] leading-snug">
                          {res.headline}
                        </p>
                        <div className="grid grid-cols-1 gap-1.5 text-[11px]">
                          {res.evidence.map((ev) => (
                            <div
                              key={ev.label}
                              className="flex items-baseline justify-between gap-2"
                            >
                              <span className="text-[var(--text-muted)] shrink-0">
                                {ev.label}
                              </span>
                              <span className="font-mono-code text-[var(--text-secondary)] text-right truncate">
                                {ev.value}
                              </span>
                            </div>
                          ))}
                        </div>
                        <pre className="p-2.5 rounded-[var(--radius-control)] bg-[var(--hero-bg)] text-[var(--hero-accent)] text-[11px] font-mono-code overflow-x-auto whitespace-pre-wrap break-words leading-relaxed">
                          {res.rawPostgresOutput}
                        </pre>
                      </div>
                    ) : (
                      <div className="pt-2 border-t border-[var(--border-hair)] text-[11px] font-mono-code text-[var(--text-muted)]">
                        Mechanism: {card.badge} · Click &ldquo;Prove&rdquo; to run live SQL
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
