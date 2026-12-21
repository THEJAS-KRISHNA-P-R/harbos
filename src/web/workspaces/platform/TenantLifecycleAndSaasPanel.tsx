import React, { useCallback, useEffect, useState } from 'react';
import { CheckCircle2, Clock, FileDown, FileText, PauseCircle, PlayCircle, PowerOff, Receipt } from 'lucide-react';
import { Badge, Button, Card, DataTable, Input, Select, Toast, type DataTableColumn } from '@web/ui/index.tsx';
import { apiDownloadText, apiRequest, downloadTextFile, formatInrFromPaise } from '@web/lib/api.ts';

interface PlatformTenantRow {
  tenant_id: string;
  slug: string;
  name_en: string;
  status: 'ACTIVE' | 'SUSPENDED' | 'OFFBOARDED';
  suspension_reason: string | null;
  active_users_count: number;
  total_lots_count: number;
  saas_plan_code: string | null;
  saas_billing_status: string | null;
  saas_monthly_fee_paise: string | null;
}

interface SaasInvoiceRow {
  saas_invoice_id: string;
  tenant_id: string;
  tenant_name_en?: string;
  gst_document_id: string;
  document_number?: string;
  billing_month: string;
  total_paise: string;
  due_date: string;
  grace_until_date: string;
  payment_status: 'UNPAID' | 'PAID' | 'OVERDUE' | 'WAIVED';
  payment_ref: string | null;
}

interface RawTenantApiRow {
  tenant_id?: string;
  tenantId?: string;
  slug?: string;
  name_en?: string;
  nameEn?: string;
  status?: 'ACTIVE' | 'SUSPENDED' | 'OFFBOARDED';
  suspension_reason?: string | null;
  suspensionReason?: string | null;
  active_users_count?: number;
  activeUsersCount?: number;
  total_lots_count?: number;
  totalLotsCount?: number;
  saas_plan_code?: string | null;
  saasPlanCode?: string | null;
  saas_billing_status?: string | null;
  saasBillingStatus?: string | null;
  saas_monthly_fee_paise?: string | null;
  saasMonthlyFeePaise?: string | null;
}

function normalizeTenantRow(raw: RawTenantApiRow): PlatformTenantRow {
  return {
    tenant_id: raw.tenant_id ?? raw.tenantId ?? '',
    slug: raw.slug ?? '',
    name_en: raw.name_en ?? raw.nameEn ?? raw.tenantId ?? raw.tenant_id ?? 'Unnamed Harbour',
    status: raw.status ?? 'ACTIVE',
    suspension_reason: raw.suspension_reason ?? raw.suspensionReason ?? null,
    active_users_count: Number(raw.active_users_count ?? raw.activeUsersCount ?? 0),
    total_lots_count: Number(raw.total_lots_count ?? raw.totalLotsCount ?? 0),
    saas_plan_code: raw.saas_plan_code ?? raw.saasPlanCode ?? null,
    saas_billing_status: raw.saas_billing_status ?? raw.saasBillingStatus ?? null,
    saas_monthly_fee_paise: raw.saas_monthly_fee_paise ?? raw.saasMonthlyFeePaise ?? null,
  };
}

export const TenantLifecycleAndSaasPanel: React.FC<{
  token: string;
  onRefresh: () => Promise<void>;
}> = ({ token, onRefresh }) => {
  const [tenants, setTenants] = useState<PlatformTenantRow[]>([]);
  const [invoices, setInvoices] = useState<SaasInvoiceRow[]>([]);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [selectedTenantId, setSelectedTenantId] = useState('');
  const [planCode, setPlanCode] = useState('MODE_A_STANDARD');
  const [monthlyFeeRupees, setMonthlyFeeRupees] = useState('25000');
  const [graceDays, setGraceDays] = useState('15');
  const [billingMonth, setBillingMonth] = useState(new Date().toISOString().slice(0, 7));
  const [paymentRef, setPaymentRef] = useState('NEFT-SAAS-2026-001');
  const [feedback, setFeedback] = useState<{ tone: 'ok' | 'danger' | 'warn'; title: string; msg: string } | null>(null);

  const loadData = useCallback(async () => {
    setLoading(true);
    try {
      const [tRes, iRes] = await Promise.all([
        apiRequest<{ tenants: RawTenantApiRow[] }>('/api/v1/tenants', { method: 'GET', token }),
        apiRequest<{ invoices: SaasInvoiceRow[] }>('/api/v1/saas/invoices', { method: 'GET', token }),
      ]);
      const tList = (tRes.tenants ?? []).map(normalizeTenantRow).filter((t) => t.tenant_id !== '');
      setTenants(tList);
      setInvoices(iRes.invoices ?? []);
      if (!selectedTenantId && tList[0]) {
        setSelectedTenantId(tList[0].tenant_id);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Request failed';
      const isForbidden = msg.includes('403') || msg.toLowerCase().includes('forbidden');
      setTenants([]);
      setInvoices([]);
      setFeedback({
        tone: isForbidden ? 'warn' : 'danger',
        title: isForbidden
          ? 'Platform governance restricted'
          : 'Unable to load tenant lifecycle & billing',
        msg: isForbidden
          ? 'Only Platform Super Admins can manage cross-tenant lifecycle and SaaS billing.'
          : msg,
      });
    } finally {
      setLoading(false);
    }
  }, [selectedTenantId, token]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  const handleLifecycle = async (tenantId: string, action: 'suspend' | 'reactivate' | 'offboard') => {
    setBusy(true);
    try {
      const body =
        action === 'suspend'
          ? { reason: 'Suspended into read-only mode via Platform Operations' }
          : action === 'offboard'
            ? { reason: 'Formal harbour offboarding with full data export' }
            : { reason: 'Reactivated by Platform Super Admin' };
      const res = await apiRequest<Record<string, unknown>>(
        `/api/v1/tenants/${encodeURIComponent(tenantId)}/${action}`,
        { method: 'POST', token, body }
      );
      if (action === 'offboard' && res.exportBundle) {
        downloadTextFile(
          `harbouros-offboard-export-${tenantId}.json`,
          JSON.stringify(res.exportBundle, null, 2),
          'application/json;charset=utf-8;'
        );
      }
      setFeedback({
        tone: action === 'reactivate' ? 'ok' : 'warn',
        title: `Tenant ${action}d (${tenantId})`,
        msg:
          action === 'suspend'
            ? 'Tenant is now enforced in read-only mode across all write APIs.'
            : action === 'offboard'
              ? 'Tenant offboarded, non-super-admin accounts deactivated, and full export downloaded.'
              : 'Tenant restored to ACTIVE operational mode.',
      });
      await loadData();
      await onRefresh();
    } catch (err) {
      setFeedback({
        tone: 'danger',
        title: `Tenant ${action} failed`,
        msg: err instanceof Error ? err.message : 'Failed',
      });
    } finally {
      setBusy(false);
    }
  };

  const handleDownloadTenantExport = async (tenantId: string, slug: string) => {
    setBusy(true);
    try {
      const exported = await apiDownloadText(`/api/v1/tenants/${encodeURIComponent(tenantId)}/export`, {
        token,
        fallbackFilename: `harbouros-export-${slug}.json`,
      });
      downloadTextFile(exported.filename, exported.content, 'application/json;charset=utf-8;');
      setFeedback({
        tone: 'ok',
        title: 'Full tenant export downloaded',
        msg: `Saved ${exported.filename} with secrets and password/PIN hashes redacted.`,
      });
    } catch (err) {
      setFeedback({
        tone: 'danger',
        title: 'Export failed',
        msg: err instanceof Error ? err.message : 'Failed',
      });
    } finally {
      setBusy(false);
    }
  };

  const handleSaveSubscription = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedTenantId) return;
    setBusy(true);
    try {
      const feePaise = Math.round((Number(monthlyFeeRupees) || 0) * 100);
      await apiRequest(`/api/v1/saas/subscriptions/${encodeURIComponent(selectedTenantId)}`, {
        method: 'PATCH',
        token,
        body: {
          planCode,
          planName: `HarbourOS Mode A (${planCode})`,
          commercialMode: 'FIXED_SAAS_ONLY',
          monthlyFeePaise: feePaise,
          gracePeriodDays: Number(graceDays) || 15,
        },
      });
      setFeedback({
        tone: 'ok',
        title: 'Mode A subscription updated',
        msg: `Updated ${selectedTenantId} to ₹${monthlyFeeRupees}/mo with ${graceDays}-day grace period.`,
      });
      await loadData();
    } catch (err) {
      setFeedback({
        tone: 'danger',
        title: 'Subscription save blocked',
        msg: err instanceof Error ? err.message : 'Failed',
      });
    } finally {
      setBusy(false);
    }
  };

  const handleGenerateSaasInvoice = async () => {
    if (!selectedTenantId) return;
    setBusy(true);
    try {
      const res = await apiRequest<{ invoice: SaasInvoiceRow }>('/api/v1/saas/invoices/generate', {
        method: 'POST',
        token,
        body: { tenantId: selectedTenantId, billingMonth },
      });
      setFeedback({
        tone: 'ok',
        title: `SaaS Invoice ${res.invoice.document_number ?? res.invoice.saas_invoice_id} ready`,
        msg: `Generated via shared GST engine for ${billingMonth}. Due ${res.invoice.due_date}, grace until ${res.invoice.grace_until_date}.`,
      });
      await loadData();
    } catch (err) {
      setFeedback({
        tone: 'danger',
        title: 'Invoice generation failed',
        msg: err instanceof Error ? err.message : 'Failed',
      });
    } finally {
      setBusy(false);
    }
  };

  const handleMarkPaid = async (inv: SaasInvoiceRow) => {
    setBusy(true);
    try {
      await apiRequest(`/api/v1/saas/invoices/${encodeURIComponent(inv.saas_invoice_id)}/mark-paid`, {
        method: 'POST',
        token,
        body: { paymentRef: paymentRef.trim() || 'NEFT-CONFIRMED' },
      });
      setFeedback({
        tone: 'ok',
        title: 'SaaS invoice marked PAID',
        msg: `Reconciled ${inv.billing_month} with reference ${paymentRef}.`,
      });
      await loadData();
      await onRefresh();
    } catch (err) {
      setFeedback({
        tone: 'danger',
        title: 'Payment reconciliation failed',
        msg: err instanceof Error ? err.message : 'Failed',
      });
    } finally {
      setBusy(false);
    }
  };

  const handleEvaluateGrace = async () => {
    setBusy(true);
    try {
      const res = await apiRequest<{ evaluated: number; transitions: ReadonlyArray<{ action: string }> }>(
        '/api/v1/saas/billing/evaluate-grace',
        { method: 'POST', token, body: {} }
      );
      setFeedback({
        tone: 'ok',
        title: 'Grace-period sweep complete',
        msg: `Evaluated ${res.evaluated} unpaid SaaS invoice(s).`,
      });
      await loadData();
      await onRefresh();
    } catch (err) {
      setFeedback({
        tone: 'danger',
        title: 'Grace evaluation failed',
        msg: err instanceof Error ? err.message : 'Failed',
      });
    } finally {
      setBusy(false);
    }
  };

  const handleDownloadSaasPdf = async (inv: SaasInvoiceRow) => {
    try {
      const res = await fetch(`/api/v1/gst-documents/${encodeURIComponent(inv.gst_document_id)}/pdf`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (!res.ok) throw new Error(`PDF download failed (${res.status})`);
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${(inv.document_number ?? inv.saas_invoice_id).replace(/[^A-Z0-9_-]/gi, '-')}.pdf`;
      a.click();
      URL.revokeObjectURL(url);
    } catch (err) {
      setFeedback({
        tone: 'danger',
        title: 'PDF failed',
        msg: err instanceof Error ? err.message : 'Failed',
      });
    }
  };

  const tenantColumns: ReadonlyArray<DataTableColumn<PlatformTenantRow>> = [
    {
      key: 'tenant',
      header: 'Harbour Tenant',
      render: (r) => (
        <div className="flex flex-col gap-0.5">
          <span className="font-semibold text-xs">{r.name_en}</span>
          <span className="text-[11px] font-mono-code text-[var(--text-muted)]">
            {r.tenant_id} · {r.active_users_count} users · {r.total_lots_count} lots
          </span>
        </div>
      ),
    },
    {
      key: 'status',
      header: 'Lifecycle',
      render: (r) => (
        <Badge
          tone={r.status === 'ACTIVE' ? 'ok' : r.status === 'SUSPENDED' ? 'warn' : 'danger'}
          label={r.status}
        />
      ),
    },
    {
      key: 'saas',
      header: 'Mode A SaaS',
      mono: true,
      render: (r) =>
        r.saas_monthly_fee_paise ? (
          <span className="text-xs">
            {formatInrFromPaise(r.saas_monthly_fee_paise)}/mo ({r.saas_billing_status ?? 'ACTIVE'})
          </span>
        ) : (
          <span className="text-xs text-[var(--text-muted)]">Not configured</span>
        ),
    },
    {
      key: 'actions',
      header: 'Lifecycle & Export',
      align: 'right',
      render: (r) => (
        <div className="inline-flex flex-wrap justify-end gap-1.5">
          <Button
            size="sm"
            variant="outline"
            disabled={busy}
            icon={<FileDown className="w-3.5 h-3.5" />}
            onClick={() => void handleDownloadTenantExport(r.tenant_id, r.slug)}
          >
            Export
          </Button>
          {r.status === 'ACTIVE' && (
            <Button
              size="sm"
              variant="secondary"
              disabled={busy}
              icon={<PauseCircle className="w-3.5 h-3.5" />}
              onClick={() => void handleLifecycle(r.tenant_id, 'suspend')}
            >
              Suspend
            </Button>
          )}
          {r.status === 'SUSPENDED' && (
            <Button
              size="sm"
              variant="primary"
              disabled={busy}
              icon={<PlayCircle className="w-3.5 h-3.5" />}
              onClick={() => void handleLifecycle(r.tenant_id, 'reactivate')}
            >
              Reactivate
            </Button>
          )}
          {r.status !== 'OFFBOARDED' && (
            <Button
              size="sm"
              variant="outline"
              disabled={busy}
              icon={<PowerOff className="w-3.5 h-3.5" />}
              onClick={() => void handleLifecycle(r.tenant_id, 'offboard')}
            >
              Offboard
            </Button>
          )}
        </div>
      ),
    },
  ];

  const invoiceColumns: ReadonlyArray<DataTableColumn<SaasInvoiceRow>> = [
    {
      key: 'doc',
      header: 'Platform Invoice',
      mono: true,
      render: (r) => (
        <div className="flex flex-col gap-0.5">
          <span className="font-semibold text-xs">{r.document_number ?? r.saas_invoice_id}</span>
          <span className="text-[11px] text-[var(--text-muted)]">
            {r.tenant_name_en ?? r.tenant_id} · {r.billing_month}
          </span>
        </div>
      ),
    },
    {
      key: 'due',
      header: 'Due / Grace Until',
      mono: true,
      render: (r) => <span className="text-xs">{r.due_date} / {r.grace_until_date}</span>,
    },
    {
      key: 'total',
      header: 'Total (incl. GST)',
      align: 'right',
      mono: true,
      render: (r) => <span className="font-bold">{formatInrFromPaise(r.total_paise)}</span>,
    },
    {
      key: 'status',
      header: 'Payment',
      render: (r) => (
        <Badge
          tone={r.payment_status === 'PAID' ? 'ok' : r.payment_status === 'OVERDUE' ? 'danger' : 'warn'}
          label={r.payment_status}
        />
      ),
    },
    {
      key: 'act',
      header: 'Actions',
      align: 'right',
      render: (r) => (
        <div className="inline-flex gap-1.5">
          <Button
            size="sm"
            variant="outline"
            icon={<FileText className="w-3.5 h-3.5" />}
            onClick={() => void handleDownloadSaasPdf(r)}
          >
            PDF
          </Button>
          {r.payment_status !== 'PAID' && (
            <Button
              size="sm"
              variant="primary"
              disabled={busy}
              icon={<CheckCircle2 className="w-3.5 h-3.5" />}
              onClick={() => void handleMarkPaid(r)}
            >
              Mark Paid
            </Button>
          )}
        </div>
      ),
    },
  ];

  return (
    <div className="flex flex-col gap-5" data-testid="tenant-lifecycle-saas-panel">
      {feedback && (
        <Toast
          tone={feedback.tone}
          title={feedback.title}
          message={feedback.msg}
          onDismiss={() => setFeedback(null)}
        />
      )}

      <Card
        title="Tenant Lifecycle Governance & Full Data Export"
        subtitle="Suspend tenants into server-enforced read-only mode, reactivate, offboard with full export, or download a redacted JSON snapshot (also available via npm run tenant:export)"
      >
        <DataTable
          caption="Tenant Lifecycle Control"
          columns={tenantColumns}
          rows={tenants}
          loading={loading}
          getRowKey={(r) => r.tenant_id}
        />
      </Card>

      <Card
        title="Mode A SaaS Billing (Fixed Monthly Plan + Grace Period)"
        subtitle="Generates GST-compliant platform invoices via the shared GST engine. Revenue-share modes are blocked without active policy mode + legal sign-off."
        actions={
          <Button
            size="sm"
            variant="outline"
            loading={busy}
            icon={<Clock className="w-3.5 h-3.5" />}
            onClick={() => void handleEvaluateGrace()}
          >
            Evaluate Grace Deadlines
          </Button>
        }
      >
        <div className="flex flex-col gap-4">
          <form onSubmit={handleSaveSubscription} className="grid grid-cols-1 md:grid-cols-6 gap-3 items-end p-3.5 rounded-[var(--radius-panel)] bg-[var(--bg-sunken)] border border-[var(--border-hair)]">
            <Select
              label="Harbour Tenant"
              value={selectedTenantId}
              onChange={(e) => setSelectedTenantId(e.target.value)}
              options={
                tenants.length > 0
                  ? tenants.map((t) => ({ value: t.tenant_id, label: t.name_en }))
                  : [{ value: '', label: 'Loading…' }]
              }
            />
            <Input label="Plan Code" mono value={planCode} onChange={(e) => setPlanCode(e.target.value)} />
            <Input
              label="Monthly Fee (INR)"
              type="number"
              mono
              value={monthlyFeeRupees}
              onChange={(e) => setMonthlyFeeRupees(e.target.value)}
            />
            <Input
              label="Grace Days"
              type="number"
              mono
              value={graceDays}
              onChange={(e) => setGraceDays(e.target.value)}
            />
            <Button type="submit" variant="secondary" size="sm" loading={busy} className="w-full">
              Save Plan
            </Button>
            <div className="flex gap-2">
              <Input
                label="Billing Month"
                type="month"
                mono
                value={billingMonth}
                onChange={(e) => setBillingMonth(e.target.value)}
              />
            </div>
          </form>

          <div className="flex flex-wrap items-end justify-between gap-3">
            <div className="max-w-xs">
              <Input
                label="Payment Reference (for Mark Paid)"
                mono
                value={paymentRef}
                onChange={(e) => setPaymentRef(e.target.value)}
              />
            </div>
            <Button
              variant="primary"
              size="sm"
              loading={busy}
              disabled={!selectedTenantId}
              icon={<Receipt className="w-3.5 h-3.5" />}
              onClick={() => void handleGenerateSaasInvoice()}
            >
              Generate {billingMonth} SaaS Invoice
            </Button>
          </div>

          <DataTable
            caption="Monthly Platform SaaS Invoices"
            columns={invoiceColumns}
            rows={invoices}
            loading={loading}
            getRowKey={(r) => r.saas_invoice_id}
            emptyTitle="No SaaS invoices generated yet"
            emptyDescription="Configure a Mode A fixed monthly plan and generate a monthly GST invoice."
          />
        </div>
      </Card>
    </div>
  );
};
