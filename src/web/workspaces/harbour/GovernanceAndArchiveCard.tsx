import React, { useEffect, useState } from 'react';
import { CalendarClock, FileKey2, ShieldAlert, ShieldCheck, Save, Send, RefreshCw } from 'lucide-react';
import { Badge, Button, Card, Input, Toast } from '@web/ui/index.tsx';
import { apiRequest, downloadTextFile } from '@web/lib/api.ts';

interface OutboxEventItem {
  readonly event_id: string;
  readonly channel: string;
  readonly recipient: string;
  readonly template_code: string;
  readonly status: string;
  readonly attempts?: number;
  readonly provider_message_id?: string | null;
  readonly created_at: string;
}

interface OutboxMonitorResponse {
  readonly tenantId: string;
  readonly deadLetterTotal: number;
  readonly summary?: {
    readonly pending: number;
    readonly sent: number;
    readonly failed: number;
    readonly deadLetter: number;
  };
  readonly events: ReadonlyArray<OutboxEventItem>;
}

interface TrawlBanWindowItem {
  readonly window_id: string;
  readonly season_label: string;
  readonly starts_on: string;
  readonly ends_on: string;
  readonly exempt_vessel_classes: string;
  readonly advisory_note: string;
  readonly is_active: boolean;
  readonly updated_at: string;
}

interface TrawlBanResponse {
  readonly tenantId: string;
  readonly asOfDate: string;
  readonly banActiveToday: boolean;
  readonly activeWindow: TrawlBanWindowItem | null;
  readonly windows: ReadonlyArray<TrawlBanWindowItem>;
}

interface SignedAuditArchiveResponse {
  readonly schemaVersion: string;
  readonly generatedAt: string;
  readonly tenantId: string;
  readonly tenantSlug: string;
  readonly tenantName: string;
  readonly ledgerIntegrity: {
    readonly journalCount: number;
    readonly totalDebitsPaise: string;
    readonly totalCreditsPaise: string;
    readonly balanced: boolean;
    readonly headJournalId: string | null;
    readonly headRowHash: string | null;
    readonly headCreatedAt: string | null;
  };
  readonly auditLogCount: number;
  readonly payoutBatches: ReadonlyArray<Record<string, unknown>>;
  readonly integritySeal: {
    readonly algorithm: string;
    readonly sha256Digest: string;
    readonly signature: string;
  };
}

export const GovernanceAndArchiveCard: React.FC<{
  readonly token: string;
}> = ({ token }) => {
  const [trawlData, setTrawlData] = useState<TrawlBanResponse | null>(null);
  const [loadingTrawl, setLoadingTrawl] = useState(false);
  const [savingTrawl, setSavingTrawl] = useState(false);
  const [seasonLabel, setSeasonLabel] = useState('Kerala Monsoon Trawl Ban 2026');
  const [startsOn, setStartsOn] = useState('2026-06-09');
  const [endsOn, setEndsOn] = useState('2026-07-31');
  const [exemptClasses, setExemptClasses] = useState('TRADITIONAL_NON_MOTORIZED,INBOARD_CANOE');
  const [advisoryNote, setAdvisoryNote] = useState(
    '52-day mechanized trawler ban under Kerala Marine Fishing Regulation Act.'
  );
  const [isActive, setIsActive] = useState(true);

  const [exportingArchive, setExportingArchive] = useState(false);
  const [archiveSeal, setArchiveSeal] = useState<SignedAuditArchiveResponse | null>(null);
  const [outboxData, setOutboxData] = useState<OutboxMonitorResponse | null>(null);
  const [loadingOutbox, setLoadingOutbox] = useState(false);
  const [drainingOutbox, setDrainingOutbox] = useState(false);
  const [requeueingId, setRequeueingId] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{
    tone: 'ok' | 'danger' | 'info';
    title: string;
    message: string;
  } | null>(null);

  const loadTrawlBanWindows = async (): Promise<void> => {
    setLoadingTrawl(true);
    try {
      const res = await apiRequest<TrawlBanResponse>('/api/v1/governance/trawl-ban', {
        method: 'GET',
        token,
      });
      setTrawlData(res);
    } catch (err: unknown) {
      setFeedback({
        tone: 'danger',
        title: 'Governance Load Failed',
        message: err instanceof Error ? err.message : 'Unable to load trawl-ban calendar.',
      });
    } finally {
      setLoadingTrawl(false);
    }
  };

  const loadOutboxQueue = async (): Promise<void> => {
    setLoadingOutbox(true);
    try {
      const res = await apiRequest<OutboxMonitorResponse>('/api/v1/notifications/outbox?limit=20', {
        method: 'GET',
        token,
      });
      setOutboxData(res);
    } catch (err: unknown) {
      setOutboxData(null);
      if (err instanceof Error && !err.message.includes('403')) {
        setFeedback({
          tone: 'danger',
          title: 'Outbox Load Failed',
          message: err.message,
        });
      }
    } finally {
      setLoadingOutbox(false);
    }
  };

  const handleProcessOutbox = async (): Promise<void> => {
    setDrainingOutbox(true);
    setFeedback(null);
    try {
      const res = await apiRequest<{
        claimed: number;
        dispatched: number;
        retried: number;
        deadLettered: number;
      }>('/api/v1/notifications/outbox/process', {
        method: 'POST',
        token,
        body: { limit: 25 },
      });
      setFeedback({
        tone: res.deadLettered > 0 ? 'danger' : 'ok',
        title: 'Outbox Batch Processed',
        message: `Claimed ${res.claimed}, dispatched ${res.dispatched}, retried ${res.retried}, dead-lettered ${res.deadLettered}.`,
      });
      await loadOutboxQueue();
    } catch (err: unknown) {
      setFeedback({
        tone: 'danger',
        title: 'Outbox Drain Failed',
        message: err instanceof Error ? err.message : 'Unable to drain pending notifications.',
      });
    } finally {
      setDrainingOutbox(false);
    }
  };

  const handleRequeueOutboxEvent = async (eventId: string): Promise<void> => {
    setRequeueingId(eventId);
    setFeedback(null);
    try {
      await apiRequest(`/api/v1/notifications/outbox/${encodeURIComponent(eventId)}/requeue`, {
        method: 'POST',
        token,
      });
      setFeedback({
        tone: 'info',
        title: 'Notification Requeued',
        message: `Event ${eventId} moved back to PENDING for immediate worker delivery.`,
      });
      await loadOutboxQueue();
    } catch (err: unknown) {
      setFeedback({
        tone: 'danger',
        title: 'Requeue Failed',
        message: err instanceof Error ? err.message : 'Unable to requeue notification event.',
      });
    } finally {
      setRequeueingId(null);
    }
  };

  useEffect(() => {
    void loadTrawlBanWindows();
    void loadOutboxQueue();
  }, [token]);

  const handleSaveTrawlWindow = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault();
    setSavingTrawl(true);
    setFeedback(null);
    try {
      const saved = await apiRequest<TrawlBanWindowItem>('/api/v1/governance/trawl-ban', {
        method: 'POST',
        token,
        body: {
          seasonLabel,
          startsOn,
          endsOn,
          exemptVesselClasses: exemptClasses,
          advisoryNote,
          isActive,
        },
      });
      setFeedback({
        tone: 'ok',
        title: 'Trawl-Ban Window Saved',
        message: `${saved.season_label} (${saved.starts_on} to ${saved.ends_on}) persisted in PostgreSQL.`,
      });
      await loadTrawlBanWindows();
    } catch (err: unknown) {
      setFeedback({
        tone: 'danger',
        title: 'Save Failed',
        message: err instanceof Error ? err.message : 'Could not save trawl-ban window.',
      });
    } finally {
      setSavingTrawl(false);
    }
  };

  const handleDownloadSignedArchive = async (): Promise<void> => {
    setExportingArchive(true);
    setFeedback(null);
    try {
      const snapshot = await apiRequest<SignedAuditArchiveResponse>(
        '/api/v1/governance/audit-archive',
        {
          method: 'GET',
          token,
        }
      );
      setArchiveSeal(snapshot);
      const dateStamp = snapshot.generatedAt.slice(0, 10);
      downloadTextFile(
        `HarbourOS-Audit-Archive-${snapshot.tenantSlug}-${dateStamp}.json`,
        JSON.stringify(snapshot, null, 2),
        'application/json;charset=utf-8'
      );
      setFeedback({
        tone: 'ok',
        title: 'Signed Audit Archive Exported',
        message: `HMAC-SHA256 sealed snapshot downloaded (${snapshot.ledgerIntegrity.journalCount} journals, ${snapshot.auditLogCount} audit logs).`,
      });
    } catch (err: unknown) {
      setFeedback({
        tone: 'danger',
        title: 'Audit Archive Export Failed',
        message: err instanceof Error ? err.message : 'Failed to generate signed audit archive.',
      });
    } finally {
      setExportingArchive(false);
    }
  };

  return (
    <div className="flex flex-col gap-5" data-testid="governance-archive-panel">
      {feedback && (
        <Toast
          tone={feedback.tone}
          title={feedback.title}
          message={feedback.message}
          onDismiss={() => setFeedback(null)}
        />
      )}

      <Card
        title="Kerala Seasonal Monsoon Trawl-Ban Governance"
        subtitle="Configure statutory 52-day mechanized trawler closure windows; active advisories surface automatically on the Weighing Desk"
        actions={
          <Badge
            tone={trawlData?.banActiveToday ? 'warn' : 'ok'}
            label={trawlData?.banActiveToday ? 'BAN ACTIVE TODAY' : 'OPEN SEASON'}
          />
        }
      >
        <div className="flex flex-col gap-4">
          {trawlData?.banActiveToday && trawlData.activeWindow && (
            <div
              data-testid="active-trawl-ban-banner"
              className="flex items-start gap-2.5 rounded-[var(--radius-control)] border border-[var(--warning)]/40 bg-[var(--warning-bg)] px-3.5 py-2.5 text-xs text-[var(--warning)]"
            >
              <ShieldAlert className="w-4 h-4 shrink-0 mt-0.5" />
              <div className="min-w-0">
                <div className="font-semibold">
                  {trawlData.activeWindow.season_label} ({trawlData.activeWindow.starts_on} –{' '}
                  {trawlData.activeWindow.ends_on})
                </div>
                <div className="opacity-90 mt-0.5">
                  Exempt classes: {trawlData.activeWindow.exempt_vessel_classes} ·{' '}
                  {trawlData.activeWindow.advisory_note}
                </div>
              </div>
            </div>
          )}

          <form
            onSubmit={(e) => void handleSaveTrawlWindow(e)}
            className="grid grid-cols-1 md:grid-cols-3 gap-3"
          >
            <Input
              label="Season Label"
              value={seasonLabel}
              onChange={(e) => setSeasonLabel(e.target.value)}
              data-testid="trawl-ban-label-input"
              required
            />
            <Input
              label="Starts On (YYYY-MM-DD)"
              type="date"
              value={startsOn}
              onChange={(e) => setStartsOn(e.target.value)}
              data-testid="trawl-ban-start-input"
              required
            />
            <Input
              label="Ends On (YYYY-MM-DD)"
              type="date"
              value={endsOn}
              onChange={(e) => setEndsOn(e.target.value)}
              data-testid="trawl-ban-end-input"
              required
            />
            <Input
              label="Exempt Vessel Classes"
              value={exemptClasses}
              onChange={(e) => setExemptClasses(e.target.value)}
            />
            <div className="md:col-span-2">
              <Input
                label="Statutory Advisory Note"
                value={advisoryNote}
                onChange={(e) => setAdvisoryNote(e.target.value)}
              />
            </div>

            <div className="md:col-span-3 flex flex-wrap items-center justify-between gap-3 pt-1">
              <label className="inline-flex items-center gap-2 text-xs font-medium text-[var(--text-secondary)] cursor-pointer">
                <input
                  type="checkbox"
                  checked={isActive}
                  onChange={(e) => setIsActive(e.target.checked)}
                  className="rounded border-[var(--border-strong)]"
                />
                Enforce advisory on Weighing Desk during this window
              </label>
              <Button
                type="submit"
                variant="primary"
                size="sm"
                loading={savingTrawl}
                icon={<Save className="w-3.5 h-3.5" />}
                data-testid="save-trawl-ban-btn"
              >
                Save Trawl-Ban Window
              </Button>
            </div>
          </form>

          {!loadingTrawl && trawlData && trawlData.windows.length > 0 && (
            <div
              data-testid="persisted-trawl-ban-list"
              className="rounded-[var(--radius-control)] border border-[var(--border-hair)] bg-[var(--bg-sunken)]/60 p-3 flex flex-col gap-2"
            >
              <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                <CalendarClock className="w-3.5 h-3.5" />
                Configured Governance Windows ({trawlData.windows.length})
              </div>
              <div className="divide-y divide-[var(--border-hair)]">
                {trawlData.windows.map((w) => (
                  <div
                    key={w.window_id}
                    className="py-2 first:pt-0 last:pb-0 flex flex-wrap items-center justify-between gap-2 text-xs"
                  >
                    <div className="min-w-0">
                      <span className="font-semibold text-[var(--text-primary)]">
                        {w.season_label}
                      </span>
                      <span className="ml-2 font-mono-code text-[var(--text-muted)]">
                        {w.starts_on} → {w.ends_on}
                      </span>
                    </div>
                    <Badge
                      tone={w.is_active ? 'info' : 'neutral'}
                      label={w.is_active ? 'ACTIVE RULE' : 'INACTIVE'}
                    />
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      </Card>

      <Card
        title="Signed Off-Site Statutory Audit Archive"
        subtitle="Export a cryptographically sealed JSON archive (SHA-256 digest + HMAC-SHA256 signature) for Fisheries Department & off-site vault storage"
        actions={
          <Button
            variant="primary"
            size="sm"
            loading={exportingArchive}
            icon={<FileKey2 className="w-4 h-4" />}
            onClick={() => void handleDownloadSignedArchive()}
            data-testid="download-signed-archive-btn"
          >
            Download Signed Audit Archive
          </Button>
        }
      >
        {archiveSeal ? (
          <div
            data-testid="signed-audit-archive-seal"
            className="rounded-[var(--radius-control)] border border-[var(--border-hair)] bg-[var(--bg-sunken)] p-3.5 flex flex-col gap-2 text-xs"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5 font-semibold text-[var(--text-primary)]">
                <ShieldCheck className="w-4 h-4 text-[var(--brand)]" />
                {archiveSeal.schemaVersion} · {archiveSeal.tenantName}
              </span>
              <Badge
                tone={archiveSeal.ledgerIntegrity.balanced ? 'ok' : 'danger'}
                label={
                  archiveSeal.ledgerIntegrity.balanced
                    ? 'DOUBLE-ENTRY BALANCED'
                    : 'LEDGER IMBALANCE'
                }
              />
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 font-mono-code text-[11px] text-[var(--text-secondary)]">
              <div>Journals: {archiveSeal.ledgerIntegrity.journalCount}</div>
              <div>Audit Logs: {archiveSeal.auditLogCount}</div>
              <div>Payout Batches: {archiveSeal.payoutBatches.length}</div>
            </div>
            <div className="font-mono-code text-[11px] text-[var(--text-muted)] break-all">
              SHA-256: {archiveSeal.integritySeal.sha256Digest}
            </div>
            <div className="font-mono-code text-[11px] text-[var(--text-muted)] break-all">
              {archiveSeal.integritySeal.algorithm}: {archiveSeal.integritySeal.signature}
            </div>
          </div>
        ) : (
          <p className="text-xs text-[var(--text-muted)]">
            Generate a sealed archive snapshot at end-of-shift to preserve double-entry trial
            balance totals, head ledger chain hash, and payout batch UTR references off-site.
          </p>
        )}
      </Card>

      <Card
        title="Transactional Notification Outbox (SMS & WhatsApp)"
        subtitle="Live dispatch log for fisherman sale receipts, payout UTR alerts, and dead-letter monitoring"
        actions={
          <div className="flex flex-wrap items-center gap-2">
            {outboxData?.summary && (
              <Badge
                tone={outboxData.summary.pending > 0 ? 'warn' : 'neutral'}
                label={`PENDING: ${outboxData.summary.pending}`}
              />
            )}
            <Badge
              tone={(outboxData?.deadLetterTotal ?? 0) > 0 ? 'danger' : 'ok'}
              label={`DEAD LETTER: ${outboxData?.deadLetterTotal ?? 0}`}
            />
            <Button
              variant="secondary"
              size="sm"
              loading={drainingOutbox}
              icon={<Send className="w-3.5 h-3.5" />}
              onClick={() => void handleProcessOutbox()}
              data-testid="process-outbox-btn"
            >
              Drain Pending
            </Button>
            <Button
              variant="outline"
              size="sm"
              loading={loadingOutbox}
              icon={<RefreshCw className="w-3.5 h-3.5" />}
              onClick={() => void loadOutboxQueue()}
              data-testid="refresh-outbox-btn"
            >
              Refresh
            </Button>
          </div>
        }
      >
        <div data-testid="outbox-monitor-panel">
          {outboxData && outboxData.events.length > 0 ? (
            <div className="divide-y divide-[var(--border-hair)] rounded-[var(--radius-control)] border border-[var(--border-hair)] bg-[var(--bg-sunken)]/50 overflow-hidden">
              {outboxData.events.slice(0, 10).map((ev) => (
                <div
                  key={ev.event_id}
                  className="px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs"
                >
                  <div className="min-w-0 flex items-center gap-2">
                    <Send className="w-3.5 h-3.5 text-[var(--brand)] shrink-0" />
                    <span className="font-mono-code font-semibold text-[var(--text-primary)]">
                      {ev.template_code}
                    </span>
                    <span className="text-[var(--text-muted)]">
                      {ev.channel} · {ev.recipient}
                    </span>
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    {ev.provider_message_id && (
                      <span className="font-mono-code text-[11px] text-[var(--text-muted)]">
                        {ev.provider_message_id.slice(0, 18)}
                      </span>
                    )}
                    <Badge
                      tone={
                        ev.status.startsWith('DISPATCHED') || ev.status === 'SENT'
                          ? 'ok'
                          : ev.status === 'DEAD_LETTER' || ev.status === 'FAILED'
                            ? 'danger'
                            : 'warn'
                      }
                      label={ev.status}
                    />
                    {(ev.status === 'DEAD_LETTER' || ev.status === 'FAILED') && (
                      <Button
                        size="sm"
                        variant="outline"
                        loading={requeueingId === ev.event_id}
                        onClick={() => void handleRequeueOutboxEvent(ev.event_id)}
                        data-testid={`requeue-outbox-${ev.event_id}`}
                      >
                        Requeue
                      </Button>
                    )}
                  </div>
                </div>
              ))}
            </div>
          ) : (
            <p className="text-xs text-[var(--text-muted)]">
              No outbound fisherman notifications queued yet for this harbour.
            </p>
          )}
        </div>
      </Card>
    </div>
  );
};
