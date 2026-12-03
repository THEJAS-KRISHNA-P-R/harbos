import React, { useMemo, useState } from 'react';
import { Check, Copy, ExternalLink, MessageSquare } from 'lucide-react';
import { Button, Modal } from '@web/ui/index.tsx';
import type { BootstrapData } from '@web/lib/api.ts';
import { computeDailySpeciesMarketRates } from '@web/lib/market-intelligence.ts';
import { buildHarbourDailyBriefingText } from '@web/lib/harbour-briefing.ts';
import { buildWhatsAppShareUrl } from '@web/lib/escpos-receipt.ts';

export const DailyBriefingModal: React.FC<{
  readonly open: boolean;
  readonly onClose: () => void;
  readonly data: BootstrapData;
}> = ({ open, onClose, data }) => {
  const [locale, setLocale] = useState<'en' | 'ml'>('en');
  const [copied, setCopied] = useState(false);
  const [copyError, setCopyError] = useState<string | null>(null);

  const marketRates = useMemo(
    () =>
      computeDailySpeciesMarketRates({
        species: data.species,
        lots: data.lots,
        allocations: data.allocations,
      }),
    [data.species, data.lots, data.allocations]
  );

  const briefingText = useMemo(
    () =>
      buildHarbourDailyBriefingText({
        data,
        marketRates,
        locale,
      }),
    [data, marketRates, locale]
  );

  const whatsAppHref = useMemo(() => buildWhatsAppShareUrl(briefingText), [briefingText]);

  const handleCopy = async () => {
    setCopyError(null);
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        await navigator.clipboard.writeText(briefingText);
        setCopied(true);
        window.setTimeout(() => setCopied(false), 2000);
      } else {
        setCopyError('Clipboard unavailable in this browser context.');
      }
    } catch (err) {
      setCopyError(err instanceof Error ? err.message : 'Unable to copy briefing text.');
    }
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="Daily Harbour Shift Briefing"
      description="Share morning landings, GTV, fisherman payout, and cleared mandi rates with the HMS WhatsApp group."
      footer={
        <>
          <Button
            type="button"
            variant="outline"
            icon={copied ? <Check className="w-4 h-4" /> : <Copy className="w-4 h-4" />}
            onClick={() => {
              void handleCopy();
            }}
          >
            {copied ? 'Copied Briefing' : 'Copy Briefing'}
          </Button>
          <a
            href={whatsAppHref}
            target="_blank"
            rel="noopener noreferrer"
            data-testid="briefing-whatsapp-link"
            className="inline-flex items-center justify-center gap-2 rounded-[var(--radius-control)] bg-[var(--brand)] px-4 py-2 text-xs font-semibold text-[var(--brand-fg)] hover:opacity-95 transition-opacity"
          >
            <MessageSquare className="w-4 h-4" />
            <span>Share on WhatsApp</span>
            <ExternalLink className="w-3.5 h-3.5 opacity-80" />
          </a>
        </>
      }
    >
      <div data-testid="harbour-briefing-modal" className="flex flex-col gap-3">
        <div className="flex items-center justify-between gap-2">
          <span className="text-xs font-semibold text-[var(--text-secondary)]">
            Briefing Language
          </span>
          <div className="inline-flex rounded-[var(--radius-control)] border border-[var(--border-hair)] bg-[var(--bg-sunken)] p-0.5">
            <button
              type="button"
              data-testid="briefing-lang-en"
              onClick={() => setLocale('en')}
              className={`px-3 py-1 rounded-[var(--radius-control)] text-xs font-semibold transition-colors cursor-pointer ${
                locale === 'en'
                  ? 'bg-[var(--brand)] text-[var(--brand-fg)]'
                  : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
              }`}
            >
              English
            </button>
            <button
              type="button"
              data-testid="briefing-lang-ml"
              onClick={() => setLocale('ml')}
              className={`px-3 py-1 rounded-[var(--radius-control)] text-xs font-semibold transition-colors cursor-pointer ${
                locale === 'ml'
                  ? 'bg-[var(--brand)] text-[var(--brand-fg)]'
                  : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
              }`}
            >
              മലയാളം
            </button>
          </div>
        </div>

        <pre
          data-testid="harbour-briefing-preview"
          className="rounded-[var(--radius-panel)] border border-[var(--border-hair)] bg-[var(--bg-sunken)] p-4 text-xs leading-relaxed text-[var(--text-primary)] whitespace-pre-wrap font-mono-code tabular-nums max-h-[340px] overflow-y-auto"
        >
          {briefingText}
        </pre>

        {copyError && (
          <p className="text-xs text-[var(--danger-fg)]" role="alert">
            {copyError}
          </p>
        )}
      </div>
    </Modal>
  );
};
