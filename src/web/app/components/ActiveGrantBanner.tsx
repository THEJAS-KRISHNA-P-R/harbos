import React, { useCallback, useEffect, useState } from 'react';
import { ShieldAlert, Clock } from 'lucide-react';
import { apiRequest } from '@web/lib/api.ts';
import {
  computeRemainingSeconds,
  formatGrantCountdown,
  scopeLabelKey,
  type AccessGrantView,
} from '@web/lib/operator-access.ts';
import { useVisibilityClock, useVisibleInterval } from '@web/lib/useVisibilityClock.ts';
import { useI18n } from '@web/i18n/index.tsx';

/**
 * Persistent high-visibility banner rendered for ALL tenant users whenever a platform operator
 * (SUPER_ADMIN) holds an active, tenant-approved access grant. Polls every 30s while visible
 * and ticks countdown timers only while at least one grant is active.
 */
export const ActiveGrantBanner: React.FC<{
  token: string | null;
  tenantId: string | null;
}> = ({ token, tenantId }) => {
  const { t } = useI18n();
  const [grants, setGrants] = useState<AccessGrantView[]>([]);

  const poll = useCallback(async (): Promise<void> => {
    if (!token || !tenantId) return;
    try {
      const res = await apiRequest<{ activeGrants: AccessGrantView[] }>(
        '/api/v1/access-grants/active-banner',
        { method: 'GET', token }
      );
      setGrants(res.activeGrants ?? []);
    } catch {
      setGrants([]);
    }
  }, [token, tenantId]);

  useEffect(() => {
    if (!token || !tenantId) {
      setGrants([]);
      return;
    }
    void poll();
  }, [token, tenantId, poll]);

  useVisibleInterval(
    () => {
      void poll();
    },
    30_000,
    Boolean(token && tenantId)
  );

  const hasActiveGrants = grants.length > 0;
  const nowMs = useVisibilityClock(hasActiveGrants, 1_000);

  const active = hasActiveGrants
    ? grants.filter((g) => computeRemainingSeconds(g.expiresAt, nowMs) > 0)
    : [];
  if (active.length === 0) {
    return null;
  }

  return (
    <div
      role="status"
      aria-live="polite"
      data-testid="active-operator-grant-banner"
      className="px-4 py-2.5 rounded-[var(--radius-control)] border cue-surface-amber cue-stripe-amber text-[var(--text-primary)] flex flex-wrap items-center justify-between gap-2 text-xs shadow-sm"
    >
      <div className="flex items-center gap-2 font-semibold">
        <ShieldAlert className="w-4 h-4 text-[var(--warn)] shrink-0" aria-hidden="true" />
        <span>{t('operatorAccess.bannerTitle')}</span>
      </div>
      <div className="flex flex-wrap items-center gap-2.5">
        {active.map((g) => (
          <span
            key={g.id}
            className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-[var(--radius-chip)] bg-[var(--bg-surface)] border border-[var(--border-strong)] font-mono-code tabular-nums"
          >
            <Clock className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
            <span>
              {t(scopeLabelKey(g.scope))} · {g.requestedByName || g.requestedBy} ·{' '}
              {formatGrantCountdown(computeRemainingSeconds(g.expiresAt, nowMs))}
            </span>
          </span>
        ))}
      </div>
    </div>
  );
};
