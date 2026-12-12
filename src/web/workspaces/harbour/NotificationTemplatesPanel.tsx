import React, { useCallback, useEffect, useState } from 'react';
import { MessageSquare, PlusCircle, Trash2 } from 'lucide-react';
import { Badge, Button, Card, DataTable, Input, Select, Toast, type DataTableColumn } from '@web/ui/index.tsx';
import { apiRequest } from '@web/lib/api.ts';

interface NotificationTemplateRow {
  template_id: string;
  template_code: string;
  channel: 'SMS' | 'WHATSAPP';
  locale: 'en' | 'ml';
  dlt_template_id: string;
  sender_id: string;
  body_template: string;
  variables: string[];
  is_unicode: boolean;
  is_active: boolean;
}

export const NotificationTemplatesPanel: React.FC<{ token: string }> = ({ token }) => {
  const [templates, setTemplates] = useState<NotificationTemplateRow[]>([]);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [templateCode, setTemplateCode] = useState('LOT_SOLD');
  const [channel, setChannel] = useState<'SMS' | 'WHATSAPP'>('SMS');
  const [locale, setLocale] = useState<'en' | 'ml'>('en');
  const [dltTemplateId, setDltTemplateId] = useState('');
  const [senderId, setSenderId] = useState('HARBOS');
  const [bodyTemplate, setBodyTemplate] = useState('');
  const [variablesCsv, setVariablesCsv] = useState('lotCode,boxes,netRupees');
  const [feedback, setFeedback] = useState<{ tone: 'ok' | 'danger'; title: string; msg: string } | null>(null);

  const loadTemplates = useCallback(async () => {
    setLoading(true);
    try {
      const res = await apiRequest<{ templates: NotificationTemplateRow[] }>(
        '/api/v1/notifications/templates',
        { method: 'GET', token }
      );
      setTemplates(res.templates ?? []);
    } catch (err) {
      setFeedback({
        tone: 'danger',
        title: 'Failed to load templates',
        msg: err instanceof Error ? err.message : 'Request failed',
      });
    } finally {
      setLoading(false);
    }
  }, [token]);

  useEffect(() => {
    void loadTemplates();
  }, [loadTemplates]);

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    try {
      const variables = variablesCsv
        .split(',')
        .map((v) => v.trim())
        .filter(Boolean);
      await apiRequest('/api/v1/notifications/templates', {
        method: 'PUT',
        token,
        body: {
          templateCode: templateCode.trim().toUpperCase(),
          channel,
          locale,
          dltTemplateId: dltTemplateId.trim(),
          senderId: senderId.trim().toUpperCase(),
          bodyTemplate: bodyTemplate.trim(),
          variables,
          isUnicode: locale === 'ml',
          isActive: true,
        },
      });
      setFeedback({
        tone: 'ok',
        title: 'DLT template saved',
        msg: `${templateCode.trim().toUpperCase()} (${channel}/${locale}) registered with DLT ID ${dltTemplateId.trim()}.`,
      });
      await loadTemplates();
    } catch (err) {
      setFeedback({
        tone: 'danger',
        title: 'Save failed',
        msg: err instanceof Error ? err.message : 'Validation failed',
      });
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (row: NotificationTemplateRow) => {
    try {
      await apiRequest(`/api/v1/notifications/templates/${row.template_id}`, {
        method: 'DELETE',
        token,
      });
      setFeedback({
        tone: 'ok',
        title: 'Template deleted',
        msg: `Removed ${row.template_code} (${row.channel}/${row.locale}).`,
      });
      await loadTemplates();
    } catch (err) {
      setFeedback({
        tone: 'danger',
        title: 'Delete failed',
        msg: err instanceof Error ? err.message : 'Failed',
      });
    }
  };

  const columns: ReadonlyArray<DataTableColumn<NotificationTemplateRow>> = [
    {
      key: 'code',
      header: 'Code & Channel',
      render: (r) => (
        <div className="flex flex-col gap-0.5">
          <span className="font-mono-code font-semibold text-xs">{r.template_code}</span>
          <span className="text-[11px] text-[var(--text-muted)]">
            {r.channel} · {r.locale.toUpperCase()} {r.is_unicode ? '(Unicode)' : '(GSM)'}
          </span>
        </div>
      ),
    },
    {
      key: 'dlt',
      header: 'DLT Template ID & Sender',
      mono: true,
      render: (r) => (
        <div className="flex flex-col gap-0.5 text-xs">
          <span>{r.dlt_template_id}</span>
          <span className="text-[var(--text-muted)]">Sender: {r.sender_id}</span>
        </div>
      ),
    },
    {
      key: 'body',
      header: 'Approved Body',
      render: (r) => (
        <div className="text-xs text-[var(--text-secondary)] max-w-md truncate" title={r.body_template}>
          {r.body_template}
        </div>
      ),
    },
    {
      key: 'status',
      header: 'Status',
      render: (r) => <Badge tone={r.is_active ? 'ok' : 'warn'} label={r.is_active ? 'ACTIVE' : 'DISABLED'} />,
    },
    {
      key: 'act',
      header: 'Actions',
      align: 'right',
      render: (r) => (
        <Button
          size="sm"
          variant="outline"
          icon={<Trash2 className="w-3.5 h-3.5" />}
          onClick={() => void handleDelete(r)}
        >
          Remove
        </Button>
      ),
    },
  ];

  return (
    <Card
      title="TRAI DLT Notification Templates (SMS & WhatsApp)"
      subtitle="OTP_LOGIN routes through MSG91 OTP API; all other codes route via MSG91 Flow with exact DLT template ID. Unregistered codes go straight to DEAD_LETTER."
      actions={<Badge tone="info" label={`${templates.length} registered`} />}
    >
      <div className="flex flex-col gap-4" data-testid="notification-templates-panel">
        {feedback && (
          <Toast
            tone={feedback.tone}
            title={feedback.title}
            message={feedback.msg}
            onDismiss={() => setFeedback(null)}
          />
        )}

        <form onSubmit={handleSave} className="grid grid-cols-1 md:grid-cols-6 gap-3 items-end p-3.5 rounded-[var(--radius-panel)] bg-[var(--bg-sunken)] border border-[var(--border-hair)]">
          <Input
            label="Template Code"
            mono
            value={templateCode}
            onChange={(e) => setTemplateCode(e.target.value)}
            placeholder="LOT_SOLD"
          />
          <Select
            label="Channel"
            value={channel}
            onChange={(e) => setChannel(e.target.value as 'SMS' | 'WHATSAPP')}
            options={[
              { value: 'SMS', label: 'SMS (DLT)' },
              { value: 'WHATSAPP', label: 'WhatsApp' },
            ]}
          />
          <Select
            label="Locale"
            value={locale}
            onChange={(e) => setLocale(e.target.value as 'en' | 'ml')}
            options={[
              { value: 'en', label: 'English (en)' },
              { value: 'ml', label: 'Malayalam Unicode (ml)' },
            ]}
          />
          <Input
            label="DLT Template ID"
            mono
            value={dltTemplateId}
            onChange={(e) => setDltTemplateId(e.target.value)}
            placeholder="1207168000000000009"
          />
          <Input
            label="Sender ID"
            mono
            value={senderId}
            onChange={(e) => setSenderId(e.target.value)}
            placeholder="HARBOS"
          />
          <Input
            label="Variables (CSV)"
            mono
            value={variablesCsv}
            onChange={(e) => setVariablesCsv(e.target.value)}
            placeholder="lotCode,boxes,netRupees"
          />
          <div className="md:col-span-5">
            <Input
              label="Approved Template Text"
              value={bodyTemplate}
              onChange={(e) => setBodyTemplate(e.target.value)}
              placeholder="HarbourOS: Lot {{lotCode}} ({{boxes}} boxes) sold. Net INR {{netRupees}}."
            />
          </div>
          <Button
            type="submit"
            variant="primary"
            size="sm"
            loading={saving}
            icon={<PlusCircle className="w-3.5 h-3.5" />}
            className="w-full"
          >
            Register
          </Button>
        </form>

        <DataTable
          caption="Registered DLT Notification Templates"
          columns={columns}
          rows={templates}
          loading={loading}
          getRowKey={(r) => r.template_id}
          emptyTitle="No custom DLT templates registered"
          emptyDescription="Register DLT template IDs for English and Malayalam Unicode messages."
        />
        <div className="flex items-center gap-2 text-xs text-[var(--text-muted)]">
          <MessageSquare className="w-3.5 h-3.5" />
          <span>Production requires MSG91_OTP_TEMPLATE_ID, MSG91_LOT_SOLD_TEMPLATE_ID, and MSG91_PAYOUT_READY_TEMPLATE_ID.</span>
        </div>
      </div>
    </Card>
  );
};
