import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Landmark, ShieldCheck, CheckCircle2, Trash2, RefreshCw } from 'lucide-react';
import {
  Badge,
  Button,
  Card,
  DataTable,
  Input,
  Select,
  Toast,
  humanizeCode,
  type DataTableColumn,
} from '@web/ui/index.tsx';
import {
  apiRequest,
  type BeneficiaryBankAccountRow,
  type BootstrapData,
} from '@web/lib/api.ts';
import { normalizeAndValidateIfsc, type BeneficiaryType } from '@shared/domain/bank-account.ts';

export const BeneficiaryBankAccountsPanel: React.FC<{
  data: BootstrapData;
  token: string;
  onRefresh: () => Promise<void>;
}> = ({ data, token, onRefresh }) => {
  const [accounts, setAccounts] = useState<ReadonlyArray<BeneficiaryBankAccountRow>>([]);
  const [loading, setLoading] = useState(true);
  const [mutating, setMutating] = useState(false);
  const [beneficiaryType, setBeneficiaryType] = useState<BeneficiaryType>('FISHERMAN');
  const [beneficiaryEntityId, setBeneficiaryEntityId] = useState(
    data.fishermen[0]?.fisherman_id ?? ''
  );
  const [holderName, setHolderName] = useState('');
  const [ifscCode, setIfscCode] = useState('');
  const [accountNumber, setAccountNumber] = useState('');
  const [bankName, setBankName] = useState('');
  const [branchName, setBranchName] = useState('');
  const [manualNote, setManualNote] = useState('Verified passbook copy & cancelled cheque');
  const [feedback, setFeedback] = useState<{
    tone: 'ok' | 'warn' | 'danger' | 'info';
    title: string;
    msg: string;
  } | null>(null);

  const entityOptions = useMemo(() => {
    if (beneficiaryType === 'FISHERMAN') {
      return data.fishermen.map((f) => ({
        value: f.fisherman_id,
        label: `${f.full_name} (${f.fisherman_id})`,
        defaultHolder: f.full_name,
      }));
    }
    if (beneficiaryType === 'AUCTIONEER') {
      return data.licences.map((l) => ({
        value: l.licence_id,
        label: `${l.auctioneer_name} (${l.licence_no})`,
        defaultHolder: l.auctioneer_name,
      }));
    }
    if (beneficiaryType === 'COOP') {
      return data.accounts
        .filter((a) => a.kind === 'COOP_SOCIETY_FUND')
        .map((a) => ({
          value: a.owner_entity_id,
          label: `${a.name_en} (${a.owner_entity_id})`,
          defaultHolder: a.name_en,
        }));
    }
    const hmsAccounts = data.accounts.filter((a) => a.kind === 'HMS_FUND');
    if (hmsAccounts.length > 0) {
      return hmsAccounts.map((a) => ({
        value: a.owner_entity_id,
        label: `${a.name_en} (${a.owner_entity_id})`,
        defaultHolder: a.name_en,
      }));
    }
    return data.tenant
      ? [
          {
            value: data.tenant.tenant_id,
            label: `${data.tenant.name_en} HMS (${data.tenant.tenant_id})`,
            defaultHolder: `${data.tenant.name_en} HMS`,
          },
        ]
      : [];
  }, [beneficiaryType, data.fishermen, data.licences, data.accounts, data.tenant]);

  useEffect(() => {
    const first = entityOptions[0];
    if (first && !entityOptions.some((o) => o.value === beneficiaryEntityId)) {
      setBeneficiaryEntityId(first.value);
      setHolderName(first.defaultHolder);
    }
  }, [entityOptions, beneficiaryEntityId]);

  const loadAccounts = useCallback(async () => {
    setLoading(true);
    try {
      const res = await apiRequest<{ items: ReadonlyArray<BeneficiaryBankAccountRow> }>(
        '/api/v1/beneficiary-bank-accounts',
        { token }
      );
      setAccounts(res.items);
    } catch (err) {
      setFeedback({
        tone: 'danger',
        title: 'Failed to load beneficiary bank accounts',
        msg: err instanceof Error ? err.message : 'Unable to fetch bank accounts',
      });
    } finally {
      setLoading(false);
    }
  }, [token]);

  useEffect(() => {
    void loadAccounts();
  }, [loadAccounts]);

  const ifscValidation = useMemo(() => normalizeAndValidateIfsc(ifscCode), [ifscCode]);

  const handleRegister = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault();
    if (!beneficiaryEntityId) {
      setFeedback({
        tone: 'warn',
        title: 'Select a beneficiary',
        msg: 'Choose a fisherman, auctioneer, HMS, or co-op society first.',
      });
      return;
    }
    if (!ifscValidation.valid) {
      setFeedback({
        tone: 'warn',
        title: 'Invalid IFSC code',
        msg: ifscValidation.reason,
      });
      return;
    }
    setMutating(true);
    setFeedback(null);
    try {
      const created = await apiRequest<BeneficiaryBankAccountRow>(
        '/api/v1/beneficiary-bank-accounts',
        {
          method: 'POST',
          token,
          body: {
            beneficiaryType,
            beneficiaryEntityId,
            holderName: holderName.trim(),
            ifscCode: ifscValidation.normalized,
            accountNumber: accountNumber.trim(),
            bankName: bankName.trim() || undefined,
            branchName: branchName.trim() || undefined,
          },
        }
      );
      setAccountNumber('');
      setFeedback({
        tone: 'ok',
        title: 'Bank account encrypted & registered',
        msg: `Stored ${created.accountNumberMasked} (${created.ifscCode}) as PENDING verification. Verify via penny-drop or two operators before payout inclusion.`,
      });
      await loadAccounts();
      await onRefresh();
    } catch (err) {
      setFeedback({
        tone: 'danger',
        title: 'Registration failed',
        msg: err instanceof Error ? err.message : 'Unable to register bank account',
      });
    } finally {
      setMutating(false);
    }
  };

  const handlePennyDrop = async (bankAccountId: string): Promise<void> => {
    setMutating(true);
    setFeedback(null);
    try {
      const updated = await apiRequest<BeneficiaryBankAccountRow>(
        `/api/v1/beneficiary-bank-accounts/${bankAccountId}/verify-penny-drop`,
        { method: 'POST', token }
      );
      setFeedback({
        tone: updated.verificationStatus === 'VERIFIED' ? 'ok' : 'warn',
        title: `Penny-drop status: ${humanizeCode(updated.verificationStatus)}`,
        msg: `Account ${updated.accountNumberMasked} (${updated.ifscCode}) updated via provider validation.`,
      });
      await loadAccounts();
    } catch (err) {
      setFeedback({
        tone: 'danger',
        title: 'Penny-drop verification unavailable or failed',
        msg: err instanceof Error ? err.message : 'Use audited dual-operator manual verification if penny-drop is offline.',
      });
    } finally {
      setMutating(false);
    }
  };

  const handleManualVerify = async (bankAccountId: string): Promise<void> => {
    setMutating(true);
    setFeedback(null);
    try {
      const updated = await apiRequest<BeneficiaryBankAccountRow>(
        `/api/v1/beneficiary-bank-accounts/${bankAccountId}/verify-manual`,
        {
          method: 'POST',
          token,
          body: { verificationNote: manualNote.trim() || 'Passbook & cheque verified' },
        }
      );
      setFeedback({
        tone: updated.verificationStatus === 'VERIFIED' ? 'ok' : 'info',
        title:
          updated.verificationStatus === 'VERIFIED'
            ? 'Dual-operator bank verification complete'
            : 'Key 1 recorded — awaiting 2nd operator',
        msg:
          updated.verificationStatus === 'VERIFIED'
            ? `${updated.accountNumberMasked} is now VERIFIED and eligible for payout batches.`
            : `${updated.accountNumberMasked} moved to PENDING_SECOND_APPROVAL. A different Accountant or Harbour Admin must confirm Key 2.`,
      });
      await loadAccounts();
    } catch (err) {
      setFeedback({
        tone: 'danger',
        title: 'Manual verification blocked',
        msg: err instanceof Error ? err.message : 'Dual-operator check failed',
      });
    } finally {
      setMutating(false);
    }
  };

  const handleDeactivate = async (bankAccountId: string): Promise<void> => {
    setMutating(true);
    setFeedback(null);
    try {
      await apiRequest(`/api/v1/beneficiary-bank-accounts/${bankAccountId}`, {
        method: 'DELETE',
        token,
      });
      setFeedback({
        tone: 'info',
        title: 'Bank account deactivated',
        msg: 'Deactivated bank accounts cannot be selected for payout batches.',
      });
      await loadAccounts();
    } catch (err) {
      setFeedback({
        tone: 'danger',
        title: 'Deactivation failed',
        msg: err instanceof Error ? err.message : 'Unable to deactivate bank account',
      });
    } finally {
      setMutating(false);
    }
  };

  const columns: ReadonlyArray<DataTableColumn<BeneficiaryBankAccountRow>> = [
    {
      key: 'beneficiary',
      header: 'Beneficiary',
      render: (r) => (
        <div className="flex flex-col gap-0.5">
          <span className="font-semibold text-[var(--text-primary)]">{r.holderName}</span>
          <span className="text-[11px] font-mono-code text-[var(--text-muted)]">
            {r.beneficiaryType} · {r.beneficiaryEntityId}
          </span>
        </div>
      ),
    },
    {
      key: 'acct',
      header: 'Masked Account / IFSC',
      mono: true,
      render: (r) => (
        <div className="flex flex-col gap-0.5">
          <span className="font-semibold">{r.accountNumberMasked}</span>
          <span className="text-[11px] text-[var(--text-muted)]">
            {r.ifscCode}
            {r.bankName ? ` · ${r.bankName}` : ''}
          </span>
        </div>
      ),
    },
    {
      key: 'status',
      header: 'Verification',
      render: (r) => (
        <div className="flex flex-col items-start gap-1">
          <Badge
            tone={
              r.verificationStatus === 'VERIFIED'
                ? 'ok'
                : r.verificationStatus === 'FAILED' || r.verificationStatus === 'REJECTED'
                ? 'danger'
                : 'warn'
            }
            label={r.verificationStatus}
          />
          {r.verificationMethod && (
            <span className="text-[10.5px] text-[var(--text-muted)]">
              {humanizeCode(r.verificationMethod)}
            </span>
          )}
        </div>
      ),
    },
    {
      key: 'actions',
      header: 'Actions',
      align: 'right',
      render: (r) => (
        <div className="inline-flex flex-wrap items-center justify-end gap-1.5">
          {r.verificationStatus !== 'VERIFIED' && r.isActive && (
            <>
              <Button
                variant="outline"
                size="sm"
                data-testid={`bank-penny-drop-${r.bankAccountId}`}
                loading={mutating}
                icon={<Landmark className="w-3.5 h-3.5" />}
                onClick={() => void handlePennyDrop(r.bankAccountId)}
              >
                Penny-Drop
              </Button>
              <Button
                variant="primary"
                size="sm"
                data-testid={`bank-manual-verify-${r.bankAccountId}`}
                loading={mutating}
                icon={<ShieldCheck className="w-3.5 h-3.5" />}
                onClick={() => void handleManualVerify(r.bankAccountId)}
              >
                {r.verificationStatus === 'PENDING_SECOND_APPROVAL'
                  ? 'Approve Key 2'
                  : 'Manual Key 1'}
              </Button>
            </>
          )}
          {r.verificationStatus === 'VERIFIED' && (
            <span className="inline-flex items-center gap-1 text-xs font-semibold text-[var(--decor-aqua)] mr-1">
              <CheckCircle2 className="w-3.5 h-3.5" />
              Payout Eligible
            </span>
          )}
          {r.isActive && (
            <Button
              variant="ghost"
              size="sm"
              data-testid={`bank-deactivate-${r.bankAccountId}`}
              icon={<Trash2 className="w-3.5 h-3.5" />}
              onClick={() => void handleDeactivate(r.bankAccountId)}
            >
              Deactivate
            </Button>
          )}
        </div>
      ),
    },
  ];

  return (
    <Card
      title="Encrypted Beneficiary Bank Accounts (KYC & Payout Eligibility)"
      subtitle="Account numbers are encrypted at rest (AES-256-GCM) and masked everywhere except the server-generated bank payout file. Unverified accounts are excluded from payout batches."
      actions={
        <Button
          variant="outline"
          size="sm"
          icon={<RefreshCw className="w-3.5 h-3.5" />}
          onClick={() => void loadAccounts()}
        >
          Refresh
        </Button>
      }
    >
      <div data-testid="beneficiary-bank-accounts-panel" className="flex flex-col gap-4">
        {feedback && (
          <Toast
            tone={feedback.tone}
            title={feedback.title}
            message={feedback.msg}
            onDismiss={() => setFeedback(null)}
          />
        )}

        <form
          onSubmit={handleRegister}
          data-testid="register-bank-account-form"
          className="p-4 rounded-[var(--radius-panel)] bg-[var(--bg-sunken)]/70 border border-[var(--border-hair)] grid grid-cols-1 md:grid-cols-12 gap-3 items-end"
        >
          <div className="md:col-span-3">
            <Select
              label="Beneficiary Type"
              value={beneficiaryType}
              onChange={(e) => setBeneficiaryType(e.target.value as BeneficiaryType)}
              options={[
                { value: 'FISHERMAN', label: 'Fisherman / Boat Owner' },
                { value: 'AUCTIONEER', label: 'Licensed Auctioneer' },
                { value: 'HMS', label: 'Harbour Management Society' },
                { value: 'COOP', label: 'Co-op Society Pool' },
              ]}
            />
          </div>
          <div className="md:col-span-4">
            <Select
              label="Beneficiary Entity"
              value={beneficiaryEntityId}
              onChange={(e) => {
                const nextId = e.target.value;
                setBeneficiaryEntityId(nextId);
                const match = entityOptions.find((o) => o.value === nextId);
                if (match) setHolderName(match.defaultHolder);
              }}
              options={
                entityOptions.length > 0
                  ? entityOptions.map((o) => ({ value: o.value, label: o.label }))
                  : [{ value: '', label: 'No entities registered for this type' }]
              }
            />
          </div>
          <div className="md:col-span-5">
            <Input
              label="Account Holder Name (as per bank passbook)"
              value={holderName}
              onChange={(e) => setHolderName(e.target.value)}
              placeholder="e.g. Antony Varghese"
              required
            />
          </div>
          <div className="md:col-span-3">
            <Input
              label="IFSC Code (11 chars)"
              mono
              value={ifscCode}
              onChange={(e) => setIfscCode(e.target.value.toUpperCase())}
              placeholder="FDRL0001001"
              required
            />
          </div>
          <div className="md:col-span-4">
            <Input
              label="Bank Account Number (9–18 digits)"
              mono
              value={accountNumber}
              onChange={(e) => setAccountNumber(e.target.value)}
              placeholder="Enter plaintext — encrypted server-side"
              required
            />
          </div>
          <div className="md:col-span-3">
            <Input
              label="Bank / Branch"
              value={bankName}
              onChange={(e) => setBankName(e.target.value)}
              placeholder="Federal Bank"
            />
          </div>
          <div className="md:col-span-2">
            <Button
              type="submit"
              variant="primary"
              size="sm"
              loading={mutating}
              data-testid="submit-register-bank-account-btn"
              className="w-full"
            >
              Register
            </Button>
          </div>
        </form>

        <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-3">
          <div className="flex-1 max-w-md">
            <Input
              label="Dual-Operator Manual Verification Note (audited)"
              value={manualNote}
              onChange={(e) => setManualNote(e.target.value)}
              placeholder="Passbook / cancelled cheque reference"
            />
          </div>
          <span className="text-xs text-[var(--text-muted)]">
            {accounts.filter((a) => a.verificationStatus === 'VERIFIED' && a.isActive).length} verified ·{' '}
            {accounts.length} total accounts
          </span>
        </div>

        <DataTable
          caption="Beneficiary Bank Accounts"
          columns={columns}
          rows={accounts}
          loading={loading}
          getRowKey={(r) => r.bankAccountId}
          emptyTitle="No beneficiary bank accounts registered"
          emptyDescription="Register and verify bank accounts for fishermen, auctioneers, HMS, and co-op societies before generating payout batches."
        />
      </div>
    </Card>
  );
};
