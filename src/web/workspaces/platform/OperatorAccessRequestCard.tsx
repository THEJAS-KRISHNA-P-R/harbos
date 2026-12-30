import React, { useCallback, useEffect, useState } from 'react';
import { KeyRound, Clock, ShieldCheck, RefreshCw } from 'lucide-react';
import { Button, Card, Badge, Input, Select, Toast } from '@web/ui/index.tsx';
import { apiRequest, type TenantRow } from '@web/lib/api.ts';
import {
  ALL_GRANT_SCOPES,
  computeRemainingSeconds,
  formatGrantCountdown,
  scopeLabelKey,
  validateGrantRequest,
  type AccessGrantView,
  type OperatorGrantScope,
} from '@web/lib/operator-access.ts';
import { useVisibilityClock } from '@web/lib/useVisibilityClock.ts';
import { useI18n } from '@web/i18n/index.tsx';

export const OperatorAccessRequestCard: React.FC<{
  token: string;
  currentTenantId: string;
  tenants: ReadonlyArray<TenantRow>;
  operatorAccessRequired: boolean;
  onRefresh: () => Promise<void>;
}> = ({ token, currentTenantId, tenants, operatorAccessRequired, onRefresh }) => {
  const { t } = useI18n();
  const [targetTenantId, setTargetTenantId] = useState(currentTenantId);
  const [scope, setScope] = useState<OperatorGrantScope>('DATA_READ');
  const [reason, setReason] = useState('');
  const [ticketRef, setTicketRef] = useState('');
  const [myGrants, setMyGrants] = useState<AccessGrantView[]>([]);
  const [submitting, setSubmitting] = useState(false);
  const [feedback, setFeedback] = useState<{ tone: 'ok' | 'danger'; title: string; msg: string } | null>(null);
  const hasActiveGrant = myGrants.some((g) => g.status === 'ACTIVE');
  const nowMs = useVisibilityClock(hasActiveGrant, 1_000);

  useEffect(() => {
    setTargetTenantId(currentTenantId);
  }, [currentTenantId]);

  const loadMine = useCallback(async (): Promise<void> => {
    try {
      const res = await apiRequest<{ grants: AccessGrantView[] }>(
        `/api/v1/access-grants/mine?tenantId=${encodeURIComponent(currentTenantId)}`,
        { method: 'GET', token }
      );
      setMyGrants(res.grants ?? []);
    } catch (err: unknown) {
      setFeedback({
        tone: 'danger',
        title: t('operatorAccess.requestTitle'),
        msg: err instanceof Error ? err.message : 'Could not load access requests',
      });
    }
  }, [token, currentTenantId]);

  useEffect(() => {
    void loadMine();
  }, [loadMine]);

  const handleSubmit = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault();
    const errText = validateGrantRequest(reason);
    if (errText) {
      setFeedback({ tone: 'danger', title: t('operatorAccess.requestTitle'), msg: errText });
      return;
    }
    setSubmitting(true);
    setFeedback(null);
    try {
      await apiRequest<AccessGrantView>('/api/v1/access-grants', {
        method: 'POST',
        token,
        body: {
          tenantId: targetTenantId,
          scope,
          reason: reason.trim(),
          ticketRef: ticketRef.trim(),
        },
      });
      setReason('');
      setTicketRef('');
      setFeedback({
        tone: 'ok',
        title: t('operatorAccess.requestSubmitted'),
        msg: t('operatorAccess.requestSubmittedHint'),
      });
      await loadMine();
      await onRefresh();
    } catch (err: unknown) {
      setFeedback({
        tone: 'danger',
        title: t('operatorAccess.requestTitle'),
        msg: err instanceof Error ? err.message : 'Failed to request access grant',
      });
    } finally {
      setSubmitting(false);
    }
  };

  const activeGrants = myGrants.filter(
    (g) => g.status === 'ACTIVE' && computeRemainingSeconds(g.expiresAt, nowMs) > 0
  );

  return (
    <Card
      title={t('operatorAccess.requestTitle')}
      subtitle={t('operatorAccess.noBreakGlassNote')}
      actions={
        <Button
          variant="outline"
          size="sm"
          icon={<RefreshCw className="w-3.5 h-3.5" />}
          onClick={() => void loadMine()}
        >
          {t('operatorAccess.refresh')}
        </Button>
      }
      data-testid="operator-access-request-card"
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

        {operatorAccessRequired && (
          <div className="p-3 rounded-[var(--radius-control)] border cue-surface-amber cue-stripe-amber text-xs text-[var(--text-primary)]">
            <span className="font-semibold">{t('operatorAccess.gatedNotice')}</span>
          </div>
        )}

        {activeGrants.length > 0 && (
          <div className="flex flex-wrap gap-2">
            {activeGrants.map((g) => (
              <div
                key={g.id}
                className="inline-flex items-center gap-2 px-3 py-1.5 rounded-[var(--radius-control)] border border-[var(--border-hair)] bg-[var(--bg-sunken)] text-xs"
              >
                <ShieldCheck className="w-4 h-4 text-[var(--ok)] shrink-0" />
                <span className="font-semibold">{t(scopeLabelKey(g.scope))}</span>
                <span className="inline-flex items-center gap-1 font-mono-code tabular-nums">
                  <Clock className="w-3.5 h-3.5" />
                  {formatGrantCountdown(computeRemainingSeconds(g.expiresAt, nowMs))}
                </span>
              </div>
            ))}
          </div>
        )}

        <form onSubmit={handleSubmit} className="grid grid-cols-1 md:grid-cols-2 gap-3">
          <Select
            label={t('operatorAccess.tenantLabel')}
            value={targetTenantId}
            onChange={(e) => setTargetTenantId(e.target.value)}
            options={tenants.map((tn) => ({ value: tn.tenant_id, label: tn.name_en }))}
          />
          <Select
            label={t('operatorAccess.scopeLabel')}
            value={scope}
            onChange={(e) => setScope(e.target.value as OperatorGrantScope)}
            options={ALL_GRANT_SCOPES.map((sc) => ({ value: sc, label: t(scopeLabelKey(sc)) }))}
          />
          <Input
            label={t('operatorAccess.reasonLabel')}
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            placeholder={t('operatorAccess.reasonPlaceholder')}
            required
          />
          <Input
            label={t('operatorAccess.ticketLabel')}
            value={ticketRef}
            onChange={(e) => setTicketRef(e.target.value)}
            placeholder="SUP-1042"
          />
          <div className="md:col-span-2 flex justify-end">
            <Button
              type="submit"
              variant="primary"
              loading={submitting}
              icon={<KeyRound className="w-4 h-4" />}
            >
              {t('operatorAccess.submitRequest')}
            </Button>
          </div>
        </form>

        {myGrants.length > 0 && (
          <div className="border-t border-[var(--border-hair)] pt-3 flex flex-col gap-2">
            <div className="text-xs font-semibold text-[var(--text-secondary)]">
              {t('operatorAccess.recentRequests')}
            </div>
            <div className="flex flex-col gap-1.5">
              {myGrants.slice(0, 5).map((g) => (
                <div
                  key={g.id}
                  className="flex flex-wrap items-center justify-between gap-2 text-xs p-2 rounded-[var(--radius-control)] bg-[var(--bg-sunken)] border border-[var(--border-hair)]"
                >
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge
                      tone={
                        g.status === 'ACTIVE'
                          ? 'ok'
                          : g.status === 'PENDING'
                          ? 'warn'
                          : 'neutral'
                      }
                      label={g.status}
                    />
                    <span className="font-semibold">{t(scopeLabelKey(g.scope))}</span>
                    <span className="text-[var(--text-secondary)]">{g.reason}</span>
                  </div>
                  <span className="font-mono-code text-[var(--text-secondary)]">
                    {g.status === 'ACTIVE'
                      ? formatGrantCountdown(computeRemainingSeconds(g.expiresAt, nowMs))
                      : g.ticketRef || g.id.slice(0, 12)}
                  </span>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>
    </Card>
  );
};
