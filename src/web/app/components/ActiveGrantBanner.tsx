import React, { useEffect, useState } from 'react';
import { ShieldAlert, Clock } from 'lucide-react';
import { apiRequest } from '@web/lib/api.ts';
import {
  computeRemainingSeconds,
  formatGrantCountdown,
  scopeLabelKey,
  type AccessGrantView,
} from '@web/lib/operator-access.ts';
import { useI18n } from '@web/i18n/index.tsx';

/**
 * Persistent high-visibility banner rendered for ALL tenant users whenever a platform operator
 * (SUPER_ADMIN) holds an active, tenant-approved access grant. Polls every 30s with zero client cache.
 */
export const ActiveGrantBanner: React.FC<{
  token: string | null;
  tenantId: string | null;
}> = ({ token, tenantId }) => {
  const { t } = useI18n();
  const [grants, setGrants] = useState<AccessGrantView[]>([]);
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    if (!token || !tenantId) {
      setGrants([]);
      return;
    }
    let cancelled = false;
    const poll = async (): Promise<void> => {
      try {
        const res = await apiRequest<{ activeGrants: AccessGrantView[] }>(
          '/api/v1/access-grants/active-banner',
          { method: 'GET', token }
        );
        if (!cancelled) {
          setGrants(res.activeGrants ?? []);
        }
      } catch {
        setGrants([]);
      }
    };
    void poll();
    const pollId = window.setInterval(() => void poll(), 30_000);
    const tickId = window.setInterval(() => setNowMs(Date.now()), 1_000);
    return () => {
      cancelled = true;
      window.clearInterval(pollId);
      window.clearInterval(tickId);
    };
  }, [token, tenantId]);

  const active = grants.filter((g) => computeRemainingSeconds(g.expiresAt, nowMs) > 0);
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
