import React, { useCallback, useEffect, useState } from 'react';
import { FileDown, FileText, Receipt } from 'lucide-react';
import { Badge, Button, Card, DataTable, Input, Select, Toast, type DataTableColumn } from '@web/ui/index.tsx';
import { apiDownloadText, apiRequest, downloadTextFile, formatInrFromPaise, type AllocationRow } from '@web/lib/api.ts';

interface GstDocumentRow {
  document_id: string;
  doc_type: 'TAX_INVOICE' | 'BILL_OF_SUPPLY' | 'SAAS_TAX_INVOICE';
  financial_year: string;
  document_number: string;
  business_date: string;
  billing_month: string;
  recipient_name: string;
  recipient_gstin: string | null;
  place_of_supply_state_code: string;
  supply_scope: 'INTRA_STATE' | 'INTER_STATE';
  hsn_sac_code: string;
  gst_rate_bps: number;
  taxable_value_paise: string;
  cgst_paise: string;
  sgst_paise: string;
  igst_paise: string;
  total_invoice_paise: string;
}

export const GstDocumentsPanel: React.FC<{
  token: string;
  allocations: ReadonlyArray<AllocationRow>;
}> = ({ token, allocations }) => {
  const [docs, setDocs] = useState<GstDocumentRow[]>([]);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [selectedAllocId, setSelectedAllocId] = useState(allocations[0]?.allocation_id ?? '');
  const [gstrMonth, setGstrMonth] = useState(new Date().toISOString().slice(0, 7));
  const [feedback, setFeedback] = useState<{ tone: 'ok' | 'danger'; title: string; msg: string } | null>(null);

  const loadDocs = useCallback(async () => {
    setLoading(true);
    try {
      const res = await apiRequest<{ documents: GstDocumentRow[] }>('/api/v1/gst-documents', {
        method: 'GET',
        token,
      });
      setDocs(res.documents ?? []);
    } catch (err) {
      setFeedback({
        tone: 'danger',
        title: 'Unable to load GST documents',
        msg: err instanceof Error ? err.message : 'Request failed',
      });
    } finally {
      setLoading(false);
    }
  }, [token]);

  useEffect(() => {
    void loadDocs();
  }, [loadDocs]);

  useEffect(() => {
    if (!selectedAllocId && allocations[0]) {
      setSelectedAllocId(allocations[0].allocation_id);
    }
  }, [allocations, selectedAllocId]);

  const handleIssueFromAllocation = async () => {
    if (!selectedAllocId) return;
    setBusy(true);
    try {
      const res = await apiRequest<{
        billOfSupply: GstDocumentRow;
        taxInvoice: GstDocumentRow | null;
      }>(`/api/v1/gst-documents/from-allocation/${encodeURIComponent(selectedAllocId)}`, {
        method: 'POST',
        token,
      });
      setFeedback({
        tone: 'ok',
        title: 'GST document(s) issued',
        msg: res.taxInvoice
          ? `Issued Bill of Supply ${res.billOfSupply.document_number} & Tax Invoice ${res.taxInvoice.document_number}.`
          : `Issued Bill of Supply ${res.billOfSupply.document_number} (HSN 0302 exempt).`,
      });
      await loadDocs();
    } catch (err) {
      setFeedback({
        tone: 'danger',
        title: 'Issuance failed',
        msg: err instanceof Error ? err.message : 'Failed to issue GST documents',
      });
    } finally {
      setBusy(false);
    }
  };

  const handleDownloadPdf = async (doc: GstDocumentRow) => {
    try {
      const res = await fetch(`/api/v1/gst-documents/${encodeURIComponent(doc.document_id)}/pdf`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (!res.ok) throw new Error(`PDF download failed (${res.status})`);
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${doc.document_number.replace(/[^A-Z0-9_-]/gi, '-')}.pdf`;
      a.click();
      URL.revokeObjectURL(url);
    } catch (err) {
      setFeedback({
        tone: 'danger',
        title: 'PDF download failed',
        msg: err instanceof Error ? err.message : 'Failed',
      });
    }
  };

  const handleDownloadGstr1 = async () => {
    setBusy(true);
    try {
      const exported = await apiDownloadText(
        `/api/v1/gst-documents/gstr1?month=${encodeURIComponent(gstrMonth)}&format=csv`,
        {
          token,
          fallbackFilename: `GSTR1-${gstrMonth}.csv`,
        }
      );
      downloadTextFile(exported.filename, exported.content);
      setFeedback({
        tone: 'ok',
        title: 'GSTR-1 CSV downloaded',
        msg: `Saved ${exported.filename} for monthly GST filing.`,
      });
    } catch (err) {
      setFeedback({
        tone: 'danger',
        title: 'GSTR-1 export failed',
        msg: err instanceof Error ? err.message : 'Failed',
      });
    } finally {
      setBusy(false);
    }
  };

  const columns: ReadonlyArray<DataTableColumn<GstDocumentRow>> = [
    {
      key: 'num',
      header: 'Document No',
      mono: true,
      render: (r) => (
        <div className="flex flex-col gap-0.5">
          <span className="font-semibold text-xs">{r.document_number}</span>
          <span className="text-[11px] text-[var(--text-muted)]">
            {r.business_date} · FY {r.financial_year}
          </span>
        </div>
      ),
    },
    {
      key: 'type',
      header: 'Type & HSN/SAC',
      render: (r) => (
        <div className="flex flex-col gap-0.5 items-start">
          <Badge tone={r.doc_type === 'BILL_OF_SUPPLY' ? 'info' : 'ok'} label={r.doc_type} />
          <span className="text-[11px] font-mono-code text-[var(--text-muted)]">
            {r.hsn_sac_code} · {r.supply_scope} (POS {r.place_of_supply_state_code})
          </span>
        </div>
      ),
    },
    {
      key: 'recip',
      header: 'Recipient',
      render: (r) => (
        <div className="flex flex-col gap-0.5">
          <span className="font-medium text-xs">{r.recipient_name}</span>
          <span className="text-[11px] font-mono-code text-[var(--text-muted)]">
            {r.recipient_gstin ?? 'Unregistered (B2CS)'}
          </span>
        </div>
      ),
    },
    {
      key: 'tax',
      header: 'CGST / SGST / IGST',
      align: 'right',
      mono: true,
      render: (r) => (
        <span className="text-xs">
          {r.supply_scope === 'INTRA_STATE'
            ? `C:${formatInrFromPaise(r.cgst_paise)} S:${formatInrFromPaise(r.sgst_paise)}`
            : `I:${formatInrFromPaise(r.igst_paise)}`}
        </span>
      ),
    },
    {
      key: 'total',
      header: 'Total',
      align: 'right',
      mono: true,
      render: (r) => <span className="font-bold">{formatInrFromPaise(r.total_invoice_paise)}</span>,
    },
    {
      key: 'pdf',
      header: 'PDF',
      align: 'right',
      render: (r) => (
        <Button
          size="sm"
          variant="outline"
          icon={<FileText className="w-3.5 h-3.5" />}
          onClick={() => void handleDownloadPdf(r)}
        >
          PDF
        </Button>
      ),
    },
  ];

  return (
    <Card
      title="GST Tax Invoices, Bills of Supply & GSTR-1 Export"
      subtitle="Gap-free FY series · Fresh fish gets HSN 0302 Bill of Supply · Buyer fees get SAC 996211 Tax Invoice (CGST+SGST intra-state or IGST inter-state)"
      actions={<Badge tone="info" label={`${docs.length} documents`} />}
    >
      <div className="flex flex-col gap-4" data-testid="gst-documents-panel">
        {feedback && (
          <Toast
            tone={feedback.tone}
            title={feedback.title}
            message={feedback.msg}
            onDismiss={() => setFeedback(null)}
          />
        )}

        <div className="grid grid-cols-1 md:grid-cols-12 gap-3 items-end p-3.5 rounded-[var(--radius-panel)] bg-[var(--bg-sunken)] border border-[var(--border-hair)]">
          <div className="md:col-span-5">
            <Select
              label="Issue GST Docs for Settled Allocation"
              value={selectedAllocId}
              onChange={(e) => setSelectedAllocId(e.target.value)}
              options={
                allocations.length > 0
                  ? allocations.map((a) => ({
                      value: a.allocation_id,
                      label: `${a.allocation_id} · ${formatInrFromPaise(a.hammer_paise)}`,
                    }))
                  : [{ value: '', label: 'No allocations available' }]
              }
            />
          </div>
          <div className="md:col-span-2">
            <Button
              variant="primary"
              size="sm"
              loading={busy}
              disabled={!selectedAllocId}
              icon={<Receipt className="w-3.5 h-3.5" />}
              onClick={() => void handleIssueFromAllocation()}
              className="w-full"
            >
              Issue Docs
            </Button>
          </div>
          <div className="md:col-span-3">
            <Input
              label="GSTR-1 Return Month"
              type="month"
              mono
              value={gstrMonth}
              onChange={(e) => setGstrMonth(e.target.value)}
            />
          </div>
          <div className="md:col-span-2">
            <Button
              variant="secondary"
              size="sm"
              loading={busy}
              icon={<FileDown className="w-3.5 h-3.5" />}
              onClick={() => void handleDownloadGstr1()}
              className="w-full"
            >
              GSTR-1 CSV
            </Button>
          </div>
        </div>

        <DataTable
          caption="Statutory GST Documents"
          columns={columns}
          rows={docs}
          loading={loading}
          getRowKey={(r) => r.document_id}
          emptyTitle="No GST documents issued yet"
          emptyDescription="Select a settled allocation above to generate its Bill of Supply and Tax Invoice."
        />
      </div>
    </Card>
  );
};
