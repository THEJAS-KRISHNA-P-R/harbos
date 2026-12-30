import React, { useCallback, useEffect, useState } from 'react';
import { ShieldCheck, ShieldX, KeyRound, Clock, RefreshCw, Ban } from 'lucide-react';
import { Button, Card, Badge, Input, Select, Toast, Disclosure } from '@web/ui/index.tsx';
import { apiRequest } from '@web/lib/api.ts';
import {
  computeRemainingSeconds,
  formatGrantCountdown,
  scopeLabelKey,
  type AccessGrantView,
} from '@web/lib/operator-access.ts';
import { useVisibilityClock } from '@web/lib/useVisibilityClock.ts';
import { useI18n } from '@web/i18n/index.tsx';

export const OperatorAccessPanel: React.FC<{
  token: string;
  onRefresh: () => Promise<void>;
}> = ({ token, onRefresh }) => {
  const { t } = useI18n();
  const [grants, setGrants] = useState<AccessGrantView[]>([]);
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [challengeByGrant, setChallengeByGrant] = useState<Record<string, { challengeId: string; devOtp?: string }>>({});
  const [otpByGrant, setOtpByGrant] = useState<Record<string, string>>({});
  const [durationByGrant, setDurationByGrant] = useState<Record<string, number>>({});
  const [historyOpen, setHistoryOpen] = useState(false);
  const [feedback, setFeedback] = useState<{ tone: 'ok' | 'danger'; title: string; msg: string } | null>(null);
  const hasActiveGrant = grants.some((g) => g.status === 'ACTIVE');
  const nowMs = useVisibilityClock(hasActiveGrant, 1_000);

  const loadGrants = useCallback(async (): Promise<void> => {
    setLoading(true);
    try {
      const res = await apiRequest<{ grants: AccessGrantView[] }>('/api/v1/access-grants', {
        method: 'GET',
        token,
      });
      setGrants(res.grants ?? []);
    } catch (err: unknown) {
      if (!(err instanceof Error && err.message.includes('403'))) {
        setFeedback({
          tone: 'danger',
          title: t('operatorAccess.panelTitle'),
          msg: err instanceof Error ? err.message : 'Could not load operator access grants',
        });
      }
    } finally {
      setLoading(false);
    }
  }, [token, t]);

  useEffect(() => {
    void loadGrants();
  }, [loadGrants]);

  const sendStepUpOTP = async (grantId: string): Promise<void> => {
    setBusyId(grantId);
    setFeedback(null);
    try {
      const res = await apiRequest<{ challengeId: string; devOtp?: string }>(
        `/api/v1/access-grants/${encodeURIComponent(grantId)}/step-up-otp`,
        { method: 'POST', token, body: {} }
      );
      setChallengeByGrant((prev) => ({ ...prev, [grantId]: res }));
      if (res.devOtp) {
        setOtpByGrant((prev) => ({ ...prev, [grantId]: res.devOtp ?? '' }));
      }
      setFeedback({
        tone: 'ok',
        title: t('operatorAccess.stepUpSentTitle'),
        msg: t('operatorAccess.stepUpSentHint'),
      });
    } catch (err: unknown) {
      setFeedback({
        tone: 'danger',
        title: t('operatorAccess.stepUpOtpBtn'),
        msg: err instanceof Error ? err.message : 'Failed to send step-up OTP',
      });
    } finally {
      setBusyId(null);
    }
  };

  const submitDecision = async (grantId: string, approve: boolean): Promise<void> => {
    const ch = challengeByGrant[grantId];
    const otp = (otpByGrant[grantId] ?? '').trim();
    if (!ch?.challengeId || !otp) {
      setFeedback({
        tone: 'danger',
        title: t('operatorAccess.panelTitle'),
        msg: t('operatorAccess.stepUpRequired'),
      });
      return;
    }
    setBusyId(grantId);
    setFeedback(null);
    try {
      await apiRequest<AccessGrantView>(
        `/api/v1/access-grants/${encodeURIComponent(grantId)}/decision`,
        {
          method: 'POST',
          token,
          body: {
            approve,
            durationMinutes: durationByGrant[grantId] ?? 30,
            challengeId: ch.challengeId,
            otp,
          },
        }
      );
      await loadGrants();
      await onRefresh();
    } catch (err: unknown) {
      setFeedback({
        tone: 'danger',
        title: t('operatorAccess.panelTitle'),
        msg: err instanceof Error ? err.message : 'Decision failed',
      });
    } finally {
      setBusyId(null);
    }
  };

  const revokeGrant = async (grantId: string): Promise<void> => {
    setBusyId(grantId);
    setFeedback(null);
    try {
      await apiRequest<AccessGrantView>(
        `/api/v1/access-grants/${encodeURIComponent(grantId)}/revoke`,
        { method: 'POST', token, body: {} }
      );
      await loadGrants();
      await onRefresh();
    } catch (err: unknown) {
      setFeedback({
        tone: 'danger',
        title: t('operatorAccess.revokeBtn'),
        msg: err instanceof Error ? err.message : 'Revoke failed',
      });
    } finally {
      setBusyId(null);
    }
  };

  const pending = grants.filter((g) => g.status === 'PENDING');
  const active = grants.filter(
    (g) => g.status === 'ACTIVE' && computeRemainingSeconds(g.expiresAt, nowMs) > 0
  );
  const history = grants.filter((g) => g.status !== 'PENDING' && g.status !== 'ACTIVE');

  return (
    <Card
      title={t('operatorAccess.panelTitle')}
      subtitle={t('operatorAccess.noBreakGlassNote')}
      actions={
        <Button
          variant="outline"
          size="sm"
          icon={<RefreshCw className="w-3.5 h-3.5" />}
          onClick={() => void loadGrants()}
        >
          {t('operatorAccess.refresh')}
        </Button>
      }
      data-testid="operator-access-panel"
    >
      <div className="flex flex-col gap-4">
        {feedback && (
          <Toast
            tone={feedback.tone}
            title={feedback.title}
            message={feedback.msg}
            onDismiss={() => setFeedback(null)}
          />
        )}

        {pending.length === 0 && active.length === 0 && !loading && (
          <p className="text-xs text-[var(--text-secondary)]">
            {t('operatorAccess.emptyState')}
          </p>
        )}

        {active.map((g) => (
          <div
            key={g.id}
            className="p-3.5 rounded-[var(--radius-control)] border cue-surface-amber cue-stripe-amber flex flex-col gap-2"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2 text-xs">
                <Badge tone="warn" label="ACTIVE" />
                <span className="font-semibold">{t(scopeLabelKey(g.scope))}</span>
                <span>{g.requestedByName || g.requestedBy}</span>
                <span className="inline-flex items-center gap-1 font-mono-code tabular-nums">
                  <Clock className="w-3.5 h-3.5" />
                  {formatGrantCountdown(computeRemainingSeconds(g.expiresAt, nowMs))}
                </span>
              </div>
              <Button
                variant="danger"
                size="sm"
                loading={busyId === g.id}
                icon={<Ban className="w-3.5 h-3.5" />}
                onClick={() => void revokeGrant(g.id)}
              >
                {t('operatorAccess.revokeBtn')}
              </Button>
            </div>
            <p className="text-xs text-[var(--text-secondary)]">{g.reason}</p>
          </div>
        ))}

        {pending.map((g) => (
          <div
            key={g.id}
            className="p-3.5 rounded-[var(--radius-control)] border border-[var(--border-strong)] bg-[var(--bg-sunken)] flex flex-col gap-3"
          >
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <div className="flex flex-wrap items-center gap-2">
                <Badge tone="warn" label="PENDING" />
                <span className="font-semibold">{t(scopeLabelKey(g.scope))}</span>
                <span>{g.requestedByName || g.requestedBy}</span>
                {g.ticketRef && <span className="font-mono-code">{g.ticketRef}</span>}
              </div>
            </div>
            <p className="text-xs text-[var(--text-primary)]">{g.reason}</p>
            <div className="grid grid-cols-1 md:grid-cols-3 gap-2.5 items-end">
              <Select
                label={t('operatorAccess.durationLabel')}
                value={String(durationByGrant[g.id] ?? 30)}
                onChange={(e) =>
                  setDurationByGrant((prev) => ({ ...prev, [g.id]: Number(e.target.value) }))
                }
                options={[
                  { value: '15', label: '15 min' },
                  { value: '30', label: '30 min' },
                  { value: '45', label: '45 min' },
                  { value: '60', label: '60 min (max)' },
                ]}
              />
              <Input
                label={t('operatorAccess.stepUpOtpLabel')}
                value={otpByGrant[g.id] ?? ''}
                onChange={(e) =>
                  setOtpByGrant((prev) => ({ ...prev, [g.id]: e.target.value }))
                }
                placeholder="123456"
              />
              <div className="flex flex-wrap gap-2">
                <Button
                  variant="outline"
                  size="sm"
                  loading={busyId === g.id}
                  icon={<KeyRound className="w-3.5 h-3.5" />}
                  onClick={() => void sendStepUpOTP(g.id)}
                >
                  {t('operatorAccess.stepUpOtpBtn')}
                </Button>
                <Button
                  variant="primary"
                  size="sm"
                  loading={busyId === g.id}
                  icon={<ShieldCheck className="w-3.5 h-3.5" />}
                  onClick={() => void submitDecision(g.id, true)}
                >
                  {t('operatorAccess.approveBtn')}
                </Button>
                <Button
                  variant="danger"
                  size="sm"
                  loading={busyId === g.id}
                  icon={<ShieldX className="w-3.5 h-3.5" />}
                  onClick={() => void submitDecision(g.id, false)}
                >
                  {t('operatorAccess.denyBtn')}
                </Button>
              </div>
            </div>
          </div>
        ))}

        {history.length > 0 && (
          <Disclosure
            open={historyOpen}
            onToggle={() => setHistoryOpen((prev) => !prev)}
            title={t('operatorAccess.historyTitle')}
            summary={`${history.length} past grants with audited actions`}
            testId="operator-access-history"
          >
            <div className="flex flex-col gap-2">
              {history.slice(0, 20).map((g) => (
                <div
                  key={g.id}
                  className="p-2.5 rounded-[var(--radius-control)] bg-[var(--bg-sunken)] border border-[var(--border-hair)] text-xs flex flex-col gap-1.5"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <Badge tone="neutral" label={g.status} />
                      <span className="font-semibold">{t(scopeLabelKey(g.scope))}</span>
                      <span>{g.requestedByName || g.requestedBy}</span>
                    </div>
                    <span className="font-mono-code text-[var(--text-secondary)]">
                      {g.requestedAt.slice(0, 16).replace('T', ' ')}
                    </span>
                  </div>
                  <div className="text-[var(--text-secondary)]">{g.reason}</div>
                  {g.actions && g.actions.length > 0 && (
                    <div className="pl-2 border-l-2 border-[var(--border-strong)] flex flex-col gap-0.5 font-mono-code text-[11px]">
                      {g.actions.map((a) => (
                        <div key={a.auditId}>
                          {a.createdAt.slice(0, 19).replace('T', ' ')} · {a.actionCode} ({a.targetType}: {a.targetId})
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              ))}
            </div>
          </Disclosure>
        )}
      </div>
    </Card>
  );
};
