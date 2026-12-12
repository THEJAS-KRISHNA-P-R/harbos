import React, { useCallback, useEffect, useState } from 'react';
import { KeyRound, LogOut, RefreshCw, ShieldAlert, Unlock, UserCheck, UserX } from 'lucide-react';
import { Badge, Button, Card, DataTable, Input, Select, Toast, humanizeCode, type DataTableColumn } from '@web/ui/index.tsx';
import { apiRequest } from '@web/lib/api.ts';
import type { Role } from '@shared/contracts/rbac.ts';

interface ManagedUserRow {
  user_id: string;
  tenant_id: string;
  phone_e164: string;
  full_name: string;
  role: Role;
  entity_ref_id: string | null;
  is_active: boolean;
  preferred_locale: string;
  sessions_revoked_at: string | null;
  has_supervisor_pin: boolean;
  otp_locked_until: string | null;
}

const ASSIGNABLE_ROLES: ReadonlyArray<{ value: Role; label: string }> = [
  { value: 'HARBOUR_ADMIN', label: 'Harbour Admin' },
  { value: 'ACCOUNTANT', label: 'Accountant' },
  { value: 'LICENSED_AUCTIONEER', label: 'Licensed Auctioneer' },
  { value: 'WEIGHING_OPERATOR', label: 'Weighing Operator' },
  { value: 'AUTHORIZED_INSPECTOR', label: 'Authorized Inspector' },
  { value: 'WHOLESALE_BUYER', label: 'Wholesale Buyer' },
  { value: 'FISHERMAN_BOAT_OWNER', label: 'Fisherman / Boat Owner' },
];

export const OperatorManagementPanel: React.FC<{ token: string; onRefresh?: () => Promise<void> }> = ({
  token,
  onRefresh,
}) => {
  const [users, setUsers] = useState<ManagedUserRow[]>([]);
  const [loading, setLoading] = useState(false);
  const [query, setQuery] = useState('');
  const [editingUser, setEditingUser] = useState<ManagedUserRow | null>(null);
  const [editName, setEditName] = useState('');
  const [editRole, setEditRole] = useState<Role>('WEIGHING_OPERATOR');
  const [editEntityRef, setEditEntityRef] = useState('');
  const [pinUserId, setPinUserId] = useState<string | null>(null);
  const [pinValue, setPinValue] = useState('');
  const [busyId, setBusyId] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ tone: 'ok' | 'danger' | 'info'; title: string; msg: string } | null>(null);

  const loadUsers = useCallback(async () => {
    setLoading(true);
    try {
      const qs = query.trim() ? `?q=${encodeURIComponent(query.trim())}` : '';
      const res = await apiRequest<{ users: ManagedUserRow[] }>(`/api/v1/admin/users${qs}`, {
        method: 'GET',
        token,
      });
      setUsers(res.users ?? []);
    } catch (err) {
      setFeedback({
        tone: 'danger',
        title: 'Unable to load operators',
        msg: err instanceof Error ? err.message : 'Request failed',
      });
    } finally {
      setLoading(false);
    }
  }, [query, token]);

  useEffect(() => {
    void loadUsers();
  }, [loadUsers]);

  const handleSaveEdit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingUser) return;
    setBusyId(editingUser.user_id);
    try {
      await apiRequest(`/api/v1/admin/users/${editingUser.user_id}`, {
        method: 'PATCH',
        token,
        body: {
          fullName: editName.trim(),
          role: editRole,
          entityRefId: editEntityRef.trim() || null,
        },
      });
      setFeedback({
        tone: 'ok',
        title: 'Operator updated',
        msg: `Saved role and profile updates for ${editName.trim()} (audited).`,
      });
      setEditingUser(null);
      await loadUsers();
      if (onRefresh) await onRefresh();
    } catch (err) {
      setFeedback({
        tone: 'danger',
        title: 'Update blocked',
        msg: err instanceof Error ? err.message : 'Error updating operator',
      });
    } finally {
      setBusyId(null);
    }
  };

  const handleToggleActive = async (row: ManagedUserRow) => {
    setBusyId(row.user_id);
    try {
      await apiRequest(`/api/v1/admin/users/${row.user_id}/status`, {
        method: 'POST',
        token,
        body: {
          isActive: !row.is_active,
          reason: row.is_active ? 'Deactivated by Harbour Admin' : 'Reactivated by Harbour Admin',
        },
      });
      setFeedback({
        tone: 'ok',
        title: row.is_active ? 'Operator deactivated' : 'Operator reactivated',
        msg: `${row.full_name} is now ${row.is_active ? 'inactive and signed out' : 'active'}.`,
      });
      await loadUsers();
    } catch (err) {
      setFeedback({
        tone: 'danger',
        title: 'Status change failed',
        msg: err instanceof Error ? err.message : 'Failed',
      });
    } finally {
      setBusyId(null);
    }
  };

  const handleRevokeSessions = async (row: ManagedUserRow) => {
    setBusyId(row.user_id);
    try {
      await apiRequest(`/api/v1/admin/users/${row.user_id}/revoke-sessions`, {
        method: 'POST',
        token,
        body: { reason: 'Forced session revocation from Operator Management' },
      });
      setFeedback({
        tone: 'ok',
        title: 'Sessions revoked',
        msg: `All active access & refresh tokens for ${row.full_name} were invalidated.`,
      });
      await loadUsers();
    } catch (err) {
      setFeedback({
        tone: 'danger',
        title: 'Session revocation failed',
        msg: err instanceof Error ? err.message : 'Failed',
      });
    } finally {
      setBusyId(null);
    }
  };

  const handleClearOtp = async (row: ManagedUserRow) => {
    setBusyId(row.user_id);
    try {
      await apiRequest(`/api/v1/admin/users/${row.user_id}/clear-otp-lockout`, {
        method: 'POST',
        token,
      });
      setFeedback({
        tone: 'ok',
        title: 'OTP lockout cleared',
        msg: `${row.phone_e164} can now request a fresh login OTP immediately.`,
      });
      await loadUsers();
    } catch (err) {
      setFeedback({
        tone: 'danger',
        title: 'Unlock failed',
        msg: err instanceof Error ? err.message : 'Failed',
      });
    } finally {
      setBusyId(null);
    }
  };

  const handleSetPin = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!pinUserId) return;
    setBusyId(pinUserId);
    try {
      await apiRequest(`/api/v1/admin/users/${pinUserId}/supervisor-pin`, {
        method: 'POST',
        token,
        body: { pin: pinValue.trim(), reason: 'Admin PIN reset' },
      });
      setFeedback({
        tone: 'ok',
        title: 'Supervisor PIN updated',
        msg: 'PIN saved securely using scrypt hashing (audited).',
      });
      setPinUserId(null);
      setPinValue('');
      await loadUsers();
    } catch (err) {
      setFeedback({
        tone: 'danger',
        title: 'PIN reset failed',
        msg: err instanceof Error ? err.message : 'Failed',
      });
    } finally {
      setBusyId(null);
    }
  };

  const columns: ReadonlyArray<DataTableColumn<ManagedUserRow>> = [
    {
      key: 'user',
      header: 'Operator',
      render: (r) => (
        <div className="flex flex-col gap-0.5 min-w-0">
          <span className="font-semibold text-[var(--text-primary)]">{r.full_name}</span>
          <span className="text-xs font-mono-code text-[var(--text-muted)]">
            {r.user_id} · {r.phone_e164}
          </span>
        </div>
      ),
    },
    {
      key: 'role',
      header: 'Role & Entity',
      render: (r) => (
        <div className="flex flex-col gap-0.5">
          <Badge tone={r.role === 'SUPER_ADMIN' ? 'warn' : 'info'} label={humanizeCode(r.role)} />
          {r.entity_ref_id && (
            <span className="text-[11px] font-mono-code text-[var(--text-muted)]">
              Link: {r.entity_ref_id}
            </span>
          )}
        </div>
      ),
    },
    {
      key: 'status',
      header: 'Status',
      render: (r) => (
        <div className="flex flex-col gap-1 items-start">
          <Badge tone={r.is_active ? 'ok' : 'danger'} label={r.is_active ? 'ACTIVE' : 'INACTIVE'} />
          {r.otp_locked_until && <Badge tone="warn" label="OTP LOCKED" />}
        </div>
      ),
    },
    {
      key: 'actions',
      header: 'Admin Controls',
      align: 'right',
      render: (r) => (
        <div className="inline-flex flex-wrap justify-end gap-1.5">
          <Button
            size="sm"
            variant="outline"
            disabled={busyId === r.user_id}
            onClick={() => {
              setEditingUser(r);
              setEditName(r.full_name);
              setEditRole(r.role);
              setEditEntityRef(r.entity_ref_id ?? '');
            }}
          >
            Edit
          </Button>
          <Button
            size="sm"
            variant="secondary"
            disabled={busyId === r.user_id}
            icon={r.is_active ? <UserX className="w-3.5 h-3.5" /> : <UserCheck className="w-3.5 h-3.5" />}
            onClick={() => void handleToggleActive(r)}
          >
            {r.is_active ? 'Deactivate' : 'Reactivate'}
          </Button>
          <Button
            size="sm"
            variant="outline"
            disabled={busyId === r.user_id}
            icon={<LogOut className="w-3.5 h-3.5" />}
            onClick={() => void handleRevokeSessions(r)}
          >
            Revoke
          </Button>
          <Button
            size="sm"
            variant="outline"
            disabled={busyId === r.user_id}
            icon={<Unlock className="w-3.5 h-3.5" />}
            onClick={() => void handleClearOtp(r)}
          >
            Unlock OTP
          </Button>
          <Button
            size="sm"
            variant="outline"
            disabled={busyId === r.user_id}
            icon={<KeyRound className="w-3.5 h-3.5" />}
            onClick={() => {
              setPinUserId(r.user_id);
              setPinValue('');
            }}
          >
            PIN
          </Button>
        </div>
      ),
    },
  ];

  return (
    <Card
      title="Operator Directory & Access Controls"
      subtitle="Search, edit roles/entity links, deactivate/reactivate, revoke sessions, clear OTP lockouts, and reset supervisor PINs (audited; anti-privilege-escalation enforced)"
      actions={
        <Button
          variant="outline"
          size="sm"
          icon={<RefreshCw className="w-3.5 h-3.5" />}
          onClick={() => void loadUsers()}
        >
          Refresh
        </Button>
      }
    >
      <div className="flex flex-col gap-4" data-testid="operator-management-panel">
        {feedback && (
          <Toast
            tone={feedback.tone}
            title={feedback.title}
            message={feedback.msg}
            onDismiss={() => setFeedback(null)}
          />
        )}

        <div className="max-w-sm">
          <Input
            label="Search operators"
            type="search"
            placeholder="Name, phone (+91…), user ID, or entity link…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </div>

        {editingUser && (
          <form
            onSubmit={handleSaveEdit}
            className="p-4 rounded-[var(--radius-panel)] bg-[var(--bg-sunken)] border border-[var(--border-hair)] grid grid-cols-1 md:grid-cols-4 gap-3 items-end"
          >
            <Input label="Full Name" value={editName} onChange={(e) => setEditName(e.target.value)} />
            <Select
              label="Role"
              value={editRole}
              onChange={(e) => setEditRole(e.target.value as Role)}
              options={ASSIGNABLE_ROLES}
            />
            <Input
              label="Entity Ref ID (Fisherman / Buyer / Licence)"
              mono
              value={editEntityRef}
              onChange={(e) => setEditEntityRef(e.target.value)}
              placeholder="e.g. BUY-01 or FSH-01"
            />
            <div className="flex gap-2">
              <Button type="submit" variant="primary" size="sm" loading={busyId === editingUser.user_id}>
                Save
              </Button>
              <Button type="button" variant="outline" size="sm" onClick={() => setEditingUser(null)}>
                Cancel
              </Button>
            </div>
          </form>
        )}

        {pinUserId && (
          <form
            onSubmit={handleSetPin}
            className="p-4 rounded-[var(--radius-panel)] bg-[var(--bg-sunken)] border border-[var(--border-hair)] flex flex-wrap gap-3 items-end"
          >
            <div className="flex items-center gap-2 text-xs text-[var(--text-secondary)]">
              <ShieldAlert className="w-4 h-4 text-[var(--brand)]" />
              <span>Set Supervisor PIN for <strong className="font-mono-code">{pinUserId}</strong></span>
            </div>
            <Input
              label="New 4–12 Digit PIN"
              type="password"
              mono
              value={pinValue}
              onChange={(e) => setPinValue(e.target.value)}
              placeholder="4-12 digits"
            />
            <Button type="submit" variant="primary" size="sm" loading={busyId === pinUserId}>
              Save PIN
            </Button>
            <Button type="button" variant="outline" size="sm" onClick={() => setPinUserId(null)}>
              Cancel
            </Button>
          </form>
        )}

        <DataTable
          caption="Harbour Operators"
          columns={columns}
          rows={users}
          loading={loading}
          getRowKey={(r) => r.user_id}
        />
      </div>
    </Card>
  );
};
