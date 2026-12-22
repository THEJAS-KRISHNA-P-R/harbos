export type OperatorGrantScope =
  | 'DATA_READ'
  | 'MASTERDATA_WRITE'
  | 'LOT_WRITE'
  | 'LEDGER_WRITE';

export type OperatorGrantStatus =
  | 'PENDING'
  | 'ACTIVE'
  | 'DENIED'
  | 'REVOKED'
  | 'EXPIRED';

export interface GrantAuditItem {
  auditId: string;
  actionCode: string;
  targetType: string;
  targetId: string;
  actorUserId: string;
  detailsJson: string;
  createdAt: string;
}

export interface AccessGrantView {
  id: string;
  tenantId: string;
  requestedBy: string;
  requestedByName?: string;
  approvedBy?: string;
  approvedByName?: string;
  scope: OperatorGrantScope;
  reason: string;
  ticketRef?: string;
  status: OperatorGrantStatus;
  requestedAt: string;
  approvedAt?: string;
  expiresAt?: string;
  revokedAt?: string;
  revokedBy?: string;
  remainingSeconds: number;
  actions?: GrantAuditItem[];
}

export const ALL_GRANT_SCOPES: ReadonlyArray<OperatorGrantScope> = [
  'DATA_READ',
  'MASTERDATA_WRITE',
  'LOT_WRITE',
  'LEDGER_WRITE',
];

export const MAX_GRANT_DURATION_MINUTES = 60;
export const MIN_GRANT_REASON_LENGTH = 20;

export function formatGrantCountdown(remainingSeconds: number): string {
  const clamped = Math.max(0, Math.floor(remainingSeconds));
  const mins = Math.floor(clamped / 60);
  const secs = clamped % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

export function computeRemainingSeconds(expiresAtIso: string | undefined, nowMs: number): number {
  if (!expiresAtIso) return 0;
  const expMs = Date.parse(expiresAtIso);
  if (!Number.isFinite(expMs)) return 0;
  return Math.max(0, Math.ceil((expMs - nowMs) / 1000));
}

export function isGrantActiveAt(grant: AccessGrantView, nowMs: number): boolean {
  return grant.status === 'ACTIVE' && computeRemainingSeconds(grant.expiresAt, nowMs) > 0;
}

export function validateGrantRequest(reason: string, durationMinutes?: number): string | null {
  if (reason.trim().length < MIN_GRANT_REASON_LENGTH) {
    return `Reason must be at least ${MIN_GRANT_REASON_LENGTH} characters`;
  }
  if (durationMinutes !== undefined && (durationMinutes < 1 || durationMinutes > MAX_GRANT_DURATION_MINUTES)) {
    return `Duration must be between 1 and ${MAX_GRANT_DURATION_MINUTES} minutes`;
  }
  return null;
}

export function scopeLabelKey(scope: OperatorGrantScope): string {
  switch (scope) {
    case 'DATA_READ':
      return 'operatorAccess.scopeDataRead';
    case 'MASTERDATA_WRITE':
      return 'operatorAccess.scopeMasterdataWrite';
    case 'LOT_WRITE':
      return 'operatorAccess.scopeLotWrite';
    case 'LEDGER_WRITE':
      return 'operatorAccess.scopeLedgerWrite';
  }
}
