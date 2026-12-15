import React from 'react';
import {
  LogOut,
  CheckCircle2,
  Sparkles,
  MapPin,
  Clock,
  Monitor,
  ShieldCheck,
  AlertTriangle,
  FileDown,
  UserX,
} from 'lucide-react';
import {
  Button,
  Card,
  Badge,
  Tabs,
  Input,
  Drawer,
  Toast,
  SkeletonList,
} from '@web/ui/index.tsx';
import {
  apiRequest,
  downloadTextFile,
  getRoleDisplayMeta,
  formatOperatorInitials,
  type OperatorProfileResponse,
  type SessionUser,
} from '@web/lib/api.ts';
import {
  SESSION_HISTORY_MAX_ENTRIES,
  annotateSessionHistoryWithRegionCheck,
  countUnusualRegionSessions,
  formatAuthMethodLabel,
  formatSessionTimestamp,
} from '@shared/contracts/session-history.ts';
import type { Role, WorkspaceId } from '@shared/contracts/rbac.ts';

export interface OperatorProfileDrawerProps {
  open: boolean;
  onClose: () => void;
  token: string | null;
  user: SessionUser | null;
  profileTab: 'identity' | 'switch' | 'session';
  onChangeTab: (tab: 'identity' | 'switch' | 'session') => void;
  profileData: OperatorProfileResponse | null;
  profileLoading?: boolean;
  editFullName: string;
  onChangeFullName: (val: string) => void;
  editPhoneE164: string;
  onChangePhoneE164: (val: string) => void;
  profileSaving: boolean;
  profileFeedback: {
    tone: 'ok' | 'warn' | 'danger' | 'info';
    title: string;
    msg: string;
  } | null;
  onDismissFeedback: () => void;
  onSaveProfile: (e: React.FormEvent) => Promise<void>;
  onPersonaSwitch?: (role: Role) => Promise<void>;
  onSelectWorkspace: (wsId: WorkspaceId) => void;
  onSignOut: () => Promise<void>;
  onOpenFullLoginPortal: () => void;
  demoMode?: boolean;
}

export const OperatorProfileDrawer: React.FC<OperatorProfileDrawerProps> = ({
  open,
  onClose,
  token,
  user,
  profileTab,
  onChangeTab,
  profileData,
  profileLoading = false,
  editFullName,
  onChangeFullName,
  editPhoneE164,
  onChangePhoneE164,
  profileSaving,
  profileFeedback,
  onDismissFeedback,
  onSaveProfile,
  onPersonaSwitch,
  onSelectWorkspace,
  onSignOut,
  onOpenFullLoginPortal,
  demoMode = false,
}) => {
  const isDemoMode = !import.meta.env.PROD && Boolean(demoMode);
  const [signingOut, setSigningOut] = React.useState(false);
  const [dpdpBusy, setDpdpBusy] = React.useState<'consent' | 'export' | 'erase' | null>(null);
  const [confirmEraseStep, setConfirmEraseStep] = React.useState(false);
  const [dpdpFeedback, setDpdpFeedback] = React.useState<{
    tone: 'ok' | 'danger' | 'info';
    title: string;
    msg: string;
  } | null>(null);

  const handleRecordConsent = async (): Promise<void> => {
    if (!token) return;
    setDpdpBusy('consent');
    setDpdpFeedback(null);
    try {
      await apiRequest('/api/v1/auth/consent', {
        method: 'POST',
        token,
        body: { consentVersion: 'DPDP-2023-v1.0' },
      });
      setDpdpFeedback({
        tone: 'ok',
        title: 'DPDP Consent Recorded',
        msg: 'Consent version DPDP-2023-v1.0 logged to your immutable operator audit trail.',
      });
    } catch (err: unknown) {
      setDpdpFeedback({
        tone: 'danger',
        title: 'Consent Recording Failed',
        msg: err instanceof Error ? err.message : 'Unable to record consent.',
      });
    } finally {
      setDpdpBusy(null);
    }
  };

  const handleExportPersonalData = async (): Promise<void> => {
    if (!token) return;
    setDpdpBusy('export');
    setDpdpFeedback(null);
    try {
      const exported = await apiRequest<Record<string, unknown>>('/api/v1/privacy/export', {
        method: 'GET',
        token,
      });
      downloadTextFile(
        `HarbourOS-DPDP-PersonalData-${user?.userId ?? 'operator'}.json`,
        JSON.stringify(exported, null, 2),
        'application/json;charset=utf-8'
      );
      setDpdpFeedback({
        tone: 'ok',
        title: 'Personal Data Export Downloaded',
        msg: 'DPDP Act 2023 portability bundle exported as JSON.',
      });
    } catch (err: unknown) {
      setDpdpFeedback({
        tone: 'danger',
        title: 'Data Export Failed',
        msg: err instanceof Error ? err.message : 'Unable to export personal data.',
      });
    } finally {
      setDpdpBusy(null);
    }
  };

  const handlePseudonymizePii = async (): Promise<void> => {
    if (!token) return;
    setDpdpBusy('erase');
    setDpdpFeedback(null);
    try {
      await apiRequest('/api/v1/privacy/erase', {
        method: 'POST',
        token,
        body: { reason: 'Operator requested DPDP Act 2023 personal data pseudonymization' },
      });
      setConfirmEraseStep(false);
      setDpdpFeedback({
        tone: 'info',
        title: 'PII Pseudonymized (DPDP Act 2023)',
        msg: 'Personal identifiers pseudonymized while preserving mandatory Act 16 ledger records.',
      });
    } catch (err: unknown) {
      setDpdpFeedback({
        tone: 'danger',
        title: 'Pseudonymization Failed',
        msg: err instanceof Error ? err.message : 'Unable to process erasure request.',
      });
    } finally {
      setDpdpBusy(null);
    }
  };

  const activeRoleMeta = getRoleDisplayMeta(user?.role ?? 'HARBOUR_ADMIN');
  const cleanOperatorName = (user?.fullName ?? 'Capt. Mathew Thomas')
    .replace(/\([^)]*\)/g, '')
    .trim();
  const activeInitials = formatOperatorInitials(cleanOperatorName);
  const effectiveLastKnownLocation =
    user?.lastKnownLocation ?? profileData?.lastKnownLocation ?? undefined;
  const annotatedSessionHistory = React.useMemo(
    () =>
      annotateSessionHistoryWithRegionCheck(
        profileData?.sessionHistory ?? [],
        effectiveLastKnownLocation
      ),
    [profileData?.sessionHistory, effectiveLastKnownLocation]
  );
  const unusualSessionCount = React.useMemo(
    () => countUnusualRegionSessions(annotatedSessionHistory),
    [annotatedSessionHistory]
  );

  return (
    <Drawer
      open={open}
      onClose={onClose}
      title="Operator Profile & Session"
      subtitle={activeRoleMeta.titleEn}
      footer={
        <>
          <Button
            variant="outline"
            size="sm"
            loading={signingOut}
            data-testid="operator-sign-out-btn"
            icon={<LogOut className="w-3.5 h-3.5" />}
            onClick={async () => {
              setSigningOut(true);
              try {
                await onSignOut();
              } finally {
                setSigningOut(false);
              }
            }}
          >
            Sign Out
          </Button>
          <Button variant="ghost" size="sm" onClick={onOpenFullLoginPortal}>
            Switch Account
          </Button>
          <Button variant="primary" size="sm" onClick={onClose}>
            Done
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-5">
        <div className="p-4 rounded-[var(--radius-card)] bg-[var(--bg-tint)] border border-[var(--tint-soft-border)] flex items-center gap-3.5">
          <div className="w-11 h-11 rounded-[var(--radius-control)] bg-gradient-to-br from-[var(--accent-bright)] to-[var(--brand)] text-[var(--brand-fg)] text-sm font-bold flex items-center justify-center shrink-0 shadow-[var(--shadow-cta)]">
            {activeInitials}
          </div>
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="text-[15px] font-bold text-[var(--text-primary)] truncate">
                {cleanOperatorName}
              </h3>
              <Badge tone="ok" label={activeRoleMeta.shortBadge} />
            </div>
            <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-[var(--text-secondary)] tabular-nums mt-1">
              <span>{user?.userId ?? '—'}</span>
              <span aria-hidden="true">·</span>
              <span>{user?.phoneE164 ?? '—'}</span>
              <span aria-hidden="true">·</span>
              <span>{user?.tenantId ?? '—'}</span>
            </div>
          </div>
        </div>

        <Tabs
          items={[
            { id: 'identity', label: 'Profile' },
            ...(isDemoMode
              ? [{ id: 'switch', label: 'Personas', badge: 8 }]
              : []),
            {
              id: 'session',
              label: 'Session & Activity',
              badge:
                profileData?.sessionHistory?.length ??
                profileData?.recentAudit.length ??
                0,
            },
          ]}
          activeId={!isDemoMode && profileTab === 'switch' ? 'identity' : profileTab}
          onChange={(id) => onChangeTab(id as 'identity' | 'switch' | 'session')}
        />

        {profileFeedback && (
          <Toast
            tone={profileFeedback.tone}
            title={profileFeedback.title}
            message={profileFeedback.msg}
            onDismiss={onDismissFeedback}
          />
        )}

        {profileTab === 'identity' && (
          <div className="flex flex-col gap-5">
            <Card
              title="Update Operator Profile Details"
              subtitle="Updates your harbour operator profile, records an audit entry, and refreshes your active session"
            >
              <form onSubmit={(e) => void onSaveProfile(e)} className="flex flex-col gap-4">
                <Input
                  label="Operator Full Name"
                  value={editFullName}
                  onChange={(e) => onChangeFullName(e.target.value)}
                  required
                />
                <Input
                  label="Registered Mobile Number (E.164)"
                  mono
                  value={editPhoneE164}
                  onChange={(e) => onChangePhoneE164(e.target.value)}
                  hint="Used for SMS/WhatsApp OTP login and dual-key notifications"
                  required
                />
                <div className="flex items-center justify-between gap-3 pt-1">
                  <span className="text-xs text-[var(--text-muted)]">
                    Role:{' '}
                    <strong className="text-[var(--text-primary)]">
                      {activeRoleMeta.titleEn}
                    </strong>
                  </span>
                  <Button type="submit" variant="primary" size="sm" loading={profileSaving}>
                    Save Profile
                  </Button>
                </div>
              </form>
            </Card>

            <div className="rounded-[var(--radius-card)] bg-[var(--bg-surface)] border border-[var(--border-hair)] overflow-hidden">
              <div className="px-4 py-3.5 border-b border-[var(--border-hair)] flex items-center justify-between gap-2">
                <div className="min-w-0">
                  <h4 className="text-sm font-semibold text-[var(--text-primary)]">
                    Authorized Statutory Capabilities
                  </h4>
                  <p className="text-xs text-[var(--text-secondary)] mt-0.5">
                    {activeRoleMeta.description}
                  </p>
                </div>
                <span className="text-[11px] font-medium text-[var(--text-muted)] shrink-0">
                  {activeRoleMeta.statutoryRef}
                </span>
              </div>
              <ul className="divide-y divide-[var(--border-hair)]">
                {activeRoleMeta.capabilities.map((cap) => (
                  <li
                    key={cap}
                    className="px-4 py-2.5 flex items-center gap-2.5 text-xs font-medium text-[var(--text-primary)]"
                  >
                    <CheckCircle2 className="w-4 h-4 text-[var(--brand)] shrink-0" />
                    <span>{cap}</span>
                  </li>
                ))}
              </ul>
              <div className="px-4 py-3 bg-[var(--bg-sunken)]/60 border-t border-[var(--border-hair)] flex items-center justify-end">
                <Button
                  variant="secondary"
                  size="sm"
                  icon={<Sparkles className="w-3.5 h-3.5" />}
                  onClick={() => {
                    onSelectWorkspace(activeRoleMeta.defaultWorkspace);
                    onClose();
                  }}
                >
                  Open Primary Workspace
                </Button>
              </div>
            </div>
          </div>
        )}

        {isDemoMode && profileTab === 'switch' && (
          <div className="flex flex-col gap-3">
            <p className="text-xs text-[var(--text-secondary)]">
              Switch between any of the 8 demo harbour operator personas to test role-specific workflows:
            </p>
            {(
              [
                'HARBOUR_ADMIN',
                'ACCOUNTANT',
                'WEIGHING_OPERATOR',
                'LICENSED_AUCTIONEER',
                'WHOLESALE_BUYER',
                'FISHERMAN_BOAT_OWNER',
                'AUTHORIZED_INSPECTOR',
                'SUPER_ADMIN',
              ] as const
            ).map((r) => {
              const meta = getRoleDisplayMeta(r);
              const active = user?.role === r;
              return (
                <div
                  key={r}
                  className={`p-3.5 rounded-[var(--radius-card)] border flex items-center justify-between gap-3 ${
                    active
                      ? 'bg-[var(--brand-soft)] border-[var(--brand)]'
                      : 'bg-[var(--bg-surface)] border-[var(--border-hair)]'
                  }`}
                >
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <span className="text-sm font-bold text-[var(--text-primary)]">
                        {meta.titleEn}
                      </span>
                      <span className="text-[11px] font-mono-code px-2 py-0.5 rounded-[var(--radius-chip)] bg-[var(--bg-sunken)] text-[var(--text-secondary)] whitespace-nowrap shrink-0 leading-none">
                        {meta.statutoryRef}
                      </span>
                    </div>
                    <p className="text-xs text-[var(--text-secondary)] mt-0.5">
                      {meta.description}
                    </p>
                  </div>
                  <Button
                    variant={active ? 'primary' : 'secondary'}
                    size="sm"
                    onClick={() => {
                      if (onPersonaSwitch) void onPersonaSwitch(r);
                      onClose();
                    }}
                  >
                    {active ? 'Active' : 'Switch'}
                  </Button>
                </div>
              );
            })}
          </div>
        )}

        {profileTab === 'session' && (
          <div className="flex flex-col gap-6">
            <section className="rounded-[var(--radius-card)] bg-[var(--bg-surface)] border border-[var(--border-hair)] overflow-hidden">
              <div className="px-4 py-2.5 bg-[var(--bg-sunken)]/70 border-b border-[var(--border-hair)] text-xs font-semibold text-[var(--text-secondary)]">
                Active Session Details
              </div>
              <dl className="grid grid-cols-2 divide-y divide-[var(--border-hair)] text-xs">
                <div className="px-4 py-2.5 flex flex-col gap-0.5">
                  <dt className="text-[11px] font-medium text-[var(--text-muted)]">Operator ID</dt>
                  <dd className="font-semibold text-[var(--text-primary)] tabular-nums">
                    {user?.userId ?? '—'}
                  </dd>
                </div>
                <div className="px-4 py-2.5 border-l border-[var(--border-hair)] flex flex-col gap-0.5">
                  <dt className="text-[11px] font-medium text-[var(--text-muted)]">Role</dt>
                  <dd className="font-semibold text-[var(--text-primary)]">
                    {activeRoleMeta.shortBadge}
                  </dd>
                </div>
                <div className="px-4 py-2.5 flex flex-col gap-0.5">
                  <dt className="text-[11px] font-medium text-[var(--text-muted)]">Harbour Tenant</dt>
                  <dd className="font-semibold text-[var(--text-primary)] truncate">
                    {user?.tenantId ?? '—'}
                  </dd>
                </div>
                <div className="px-4 py-2.5 border-l border-[var(--border-hair)] flex flex-col gap-0.5">
                  <dt className="text-[11px] font-medium text-[var(--text-muted)]">Phone</dt>
                  <dd className="font-semibold text-[var(--text-primary)] tabular-nums">
                    {user?.phoneE164 ?? '—'}
                  </dd>
                </div>
                {effectiveLastKnownLocation && (
                  <div
                    className="col-span-2 px-4 py-2.5 flex items-center justify-between gap-2 bg-[var(--bg-sunken)]/40"
                    data-testid="session-last-known-location"
                  >
                    <dt className="inline-flex items-center gap-1.5 text-[11px] font-medium text-[var(--text-muted)] shrink-0">
                      <MapPin className="w-3.5 h-3.5 text-[var(--brand)] shrink-0" aria-hidden="true" />
                      Usual Location
                    </dt>
                    <dd className="font-semibold text-[var(--text-primary)] text-right truncate">
                      {effectiveLastKnownLocation}
                    </dd>
                  </div>
                )}
              </dl>
            </section>

            <section
              aria-labelledby="user-session-history-heading"
              data-testid="user-session-history"
              className="flex flex-col gap-2.5"
            >
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <div className="min-w-0">
                  <h4
                    id="user-session-history-heading"
                    className="text-sm font-semibold text-[var(--text-primary)] inline-flex items-center gap-1.5"
                  >
                    <ShieldCheck className="w-4 h-4 text-[var(--brand)] shrink-0" aria-hidden="true" />
                    <span>User Session History</span>
                  </h4>
                  <p className="text-xs text-[var(--text-muted)] mt-0.5">
                    Last {SESSION_HISTORY_MAX_ENTRIES} recorded logins and locations
                  </p>
                </div>
                <div className="flex items-center gap-2 shrink-0 text-xs">
                  {unusualSessionCount > 0 && (
                    <Badge
                      tone="danger"
                      label={`${unusualSessionCount} outside usual region`}
                    />
                  )}
                  {annotatedSessionHistory.length > 0 && (
                    <span className="text-[11px] font-semibold tabular-nums text-[var(--text-muted)]">
                      {annotatedSessionHistory.length} / {SESSION_HISTORY_MAX_ENTRIES}
                    </span>
                  )}
                </div>
              </div>

              {profileLoading && !profileData ? (
                <SkeletonList
                  items={4}
                  variant="activity"
                  surface="card"
                  testId="session-history-skeleton"
                  label="Loading user session history…"
                />
              ) : annotatedSessionHistory.length > 0 ? (
                <ol
                  aria-label="Last 10 login sessions"
                  className="rounded-[var(--radius-card)] bg-[var(--bg-surface)] border border-[var(--border-hair)] divide-y divide-[var(--border-hair)] overflow-hidden"
                >
                  {annotatedSessionHistory
                    .slice(0, SESSION_HISTORY_MAX_ENTRIES)
                    .map((entry) => {
                      const isUnusual = entry.isUnusualRegion === true;
                      return (
                        <li
                          key={entry.sessionEventId}
                          data-testid="session-history-row"
                          data-unusual-region={isUnusual ? 'true' : 'false'}
                          className={`animate-session-item-in px-4 py-3 text-xs flex flex-col gap-1 ${
                            isUnusual
                              ? 'bg-[var(--warning-bg)]/80'
                              : entry.isCurrent
                                ? 'bg-[var(--brand-soft)]/35'
                                : 'bg-[var(--bg-surface)]'
                          }`}
                        >
                          <div className="flex items-center justify-between gap-2">
                            <div
                              className={`inline-flex items-center gap-1.5 font-semibold min-w-0 ${
                                isUnusual
                                  ? 'text-[var(--danger-fg)]'
                                  : 'text-[var(--text-primary)]'
                              }`}
                            >
                              {isUnusual ? (
                                <AlertTriangle
                                  className="w-3.5 h-3.5 text-[var(--danger)] shrink-0"
                                  aria-hidden="true"
                                />
                              ) : (
                                <MapPin
                                  className="w-3.5 h-3.5 text-[var(--brand)] shrink-0"
                                  aria-hidden="true"
                                />
                              )}
                              <span className="truncate">{entry.location}</span>
                            </div>
                            <div className="flex items-center gap-2 shrink-0">
                              {isUnusual && (
                                <Badge tone="danger" label="Unusual Region" />
                              )}
                              {entry.isCurrent && <Badge tone="ok" label="Current" />}
                              <span className="text-[11px] font-medium text-[var(--text-muted)]">
                                {formatAuthMethodLabel(entry.authMethod)}
                              </span>
                            </div>
                          </div>

                          {isUnusual && entry.lastKnownLocation && (
                            <div
                              className="text-[11px] font-medium text-[var(--warning)] pl-5"
                              data-testid="unusual-region-callout"
                            >
                              Outside usual region ({entry.detectedRegion ?? 'External'}) · Usual: {entry.lastKnownLocation}
                            </div>
                          )}

                          <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-0.5 pl-5 text-[11px] tabular-nums text-[var(--text-muted)]">
                            <span className="inline-flex items-center gap-1 text-[var(--text-secondary)]">
                              <Clock className="w-3 h-3 shrink-0" aria-hidden="true" />
                              <time dateTime={entry.loginAt}>
                                {formatSessionTimestamp(entry.loginAt)}
                              </time>
                            </span>
                            <span className="inline-flex items-center gap-1">
                              <Monitor className="w-3 h-3 shrink-0" aria-hidden="true" />
                              <span>
                                {entry.deviceLabel} · {entry.ipAddress}
                              </span>
                            </span>
                          </div>
                        </li>
                      );
                    })}
                </ol>
              ) : (
                <div className="p-4 rounded-[var(--radius-card)] bg-[var(--bg-surface)] border border-[var(--border-hair)] text-xs text-[var(--text-muted)]">
                  No login sessions recorded yet for this operator.
                </div>
              )}
            </section>

            <section
              data-testid="dpdp-privacy-section"
              className="rounded-[var(--radius-card)] bg-[var(--bg-surface)] border border-[var(--border-hair)] p-4 flex flex-col gap-3"
            >
              <div className="flex items-center justify-between gap-2">
                <h4 className="text-sm font-semibold text-[var(--text-primary)] inline-flex items-center gap-1.5">
                  <ShieldCheck className="w-4 h-4 text-[var(--brand)]" />
                  DPDP Act 2023 Privacy &amp; Consent
                </h4>
                <Badge tone="info" label="DPDP-2023-v1.0" />
              </div>
              <p className="text-xs text-[var(--text-secondary)]">
                Record consent, download your personal data export, or request PII pseudonymization
                while preserving statutory Kerala Act 16 ledger records.
              </p>

              {dpdpFeedback && (
                <Toast
                  tone={dpdpFeedback.tone}
                  title={dpdpFeedback.title}
                  message={dpdpFeedback.msg}
                  onDismiss={() => setDpdpFeedback(null)}
                />
              )}

              <div className="flex flex-wrap items-center gap-2">
                <Button
                  variant="secondary"
                  size="sm"
                  data-testid="dpdp-consent-btn"
                  loading={dpdpBusy === 'consent'}
                  disabled={!token || dpdpBusy !== null}
                  icon={<CheckCircle2 className="w-3.5 h-3.5" />}
                  onClick={() => void handleRecordConsent()}
                >
                  Confirm DPDP Consent
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  data-testid="dpdp-export-btn"
                  loading={dpdpBusy === 'export'}
                  disabled={!token || dpdpBusy !== null}
                  icon={<FileDown className="w-3.5 h-3.5" />}
                  onClick={() => void handleExportPersonalData()}
                >
                  Export My Data (JSON)
                </Button>
                {!confirmEraseStep ? (
                  <Button
                    variant="ghost"
                    size="sm"
                    data-testid="dpdp-erase-trigger-btn"
                    disabled={!token || dpdpBusy !== null}
                    icon={<UserX className="w-3.5 h-3.5" />}
                    onClick={() => setConfirmEraseStep(true)}
                  >
                    Pseudonymize PII
                  </Button>
                ) : (
                  <div className="flex items-center gap-1.5">
                    <Button
                      variant="danger"
                      size="sm"
                      data-testid="dpdp-erase-confirm-btn"
                      loading={dpdpBusy === 'erase'}
                      onClick={() => void handlePseudonymizePii()}
                    >
                      Confirm Erasure
                    </Button>
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => setConfirmEraseStep(false)}
                    >
                      Cancel
                    </Button>
                  </div>
                )}
              </div>
            </section>

            <section className="flex flex-col gap-2">
              <h4 className="text-sm font-semibold text-[var(--text-primary)]">
                Recent Operator Activity
              </h4>
              {profileLoading && !profileData ? (
                <SkeletonList
                  items={3}
                  variant="activity"
                  surface="card"
                  testId="operator-activity-skeleton"
                  label="Loading operator activity…"
                />
              ) : profileData && profileData.recentAudit.length > 0 ? (
                <div className="rounded-[var(--radius-card)] bg-[var(--bg-surface)] border border-[var(--border-hair)] divide-y divide-[var(--border-hair)] overflow-hidden">
                  {profileData.recentAudit.map((a) => (
                    <div
                      key={a.audit_id}
                      className="px-4 py-2.5 text-xs flex flex-col gap-1"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-semibold text-[var(--text-primary)]">
                          {a.action_code}
                        </span>
                        <span className="text-[11px] tabular-nums text-[var(--text-muted)] shrink-0">
                          {a.created_at.replace('T', ' ').slice(0, 19)}
                        </span>
                      </div>
                      <div className="text-[11px] text-[var(--text-secondary)] truncate">
                        {a.target_type} ({a.target_id}) · {a.details_json}
                      </div>
                    </div>
                  ))}
                </div>
              ) : (
                <p className="text-xs text-[var(--text-muted)]">
                  No personal audit events recorded yet for this operator in the current session.
                </p>
              )}
            </section>
          </div>
        )}
      </div>
    </Drawer>
  );
};
