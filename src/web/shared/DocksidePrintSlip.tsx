import React, { useEffect, useState } from 'react';
import { Copy, Check, MessageSquare, Printer, FileDown, Usb } from 'lucide-react';
import { QrCodeSvg } from './QrCodeSvg.tsx';
import { useI18n } from '@web/i18n/index.tsx';
import {
  buildWhatsAppShareUrl,
  formatWhatsAppReceiptText,
} from '@web/lib/escpos-receipt.ts';
import { buildDocksideSlipPdfBytes } from '@web/lib/slip-pdf.ts';
import {
  getThermalPrintSpec,
  syncThermalPrintEnvironment,
} from '@web/lib/thermal-print.ts';
import {
  detectThermalPrinterCapabilities,
  printEscPosOverBluetooth,
  printEscPosOverWebSerial,
  printEscPosOverWebUsb,
} from '@web/lib/thermal-printer-bridge.ts';

export interface DocksidePrintSlipProps {
  readonly slipType: 'LOT_TAG' | 'BUYER_SALE_SLIP' | 'FISHERMAN_SETTLEMENT_SLIP';
  readonly printFormat: '58mm' | '80mm' | 'A4';
  readonly isReprint?: boolean;
  readonly harbourName: string;
  readonly referenceNo: string;
  readonly timestampIso: string;
  readonly recipientPhoneE164?: string;
  readonly items: ReadonlyArray<{
    readonly label: string;
    readonly value: string;
    readonly highlight?: boolean;
  }>;
  readonly summaryRows?: ReadonlyArray<{
    readonly label: string;
    readonly value: string;
    readonly bold?: boolean;
  }>;
  readonly qrPayload: string;
  readonly statutoryFooter?: string;
  readonly onPrint?: () => void;
}

/**
 * Dockside Thermal & Office Slip Component with @page css rules
 * Supports 58mm (portable belt printer), 80mm (dock scale desk), and A4 formats,
 * formatted PDF voucher export, and 1-tap bilingual WhatsApp receipt sharing.
 */
export const DocksidePrintSlip: React.FC<DocksidePrintSlipProps> = ({
  slipType,
  printFormat,
  isReprint = false,
  harbourName,
  referenceNo,
  timestampIso,
  recipientPhoneE164,
  items,
  summaryRows = [],
  qrPayload,
  statutoryFooter,
  onPrint,
}) => {
  const { locale, t } = useI18n();
  const [copiedWhatsApp, setCopiedWhatsApp] = useState(false);
  const [directPrintBusy, setDirectPrintBusy] = useState(false);
  const [directPrintFeedback, setDirectPrintFeedback] = useState<{
    tone: 'ok' | 'err';
    message: string;
  } | null>(null);
  const resolvedFooter = statutoryFooter ?? t('slips.statutoryNotice');
  const printSpec = getThermalPrintSpec(printFormat);
  const printerCaps = detectThermalPrinterCapabilities();

  useEffect(() => syncThermalPrintEnvironment(printFormat), [printFormat]);

  const getFormatClasses = () => {
    switch (printFormat) {
      case '58mm':
        return 'w-[58mm] max-w-[58mm] text-[10px] p-2 leading-tight';
      case '80mm':
        return 'w-[80mm] max-w-[80mm] text-[12px] p-3 leading-normal';
      case 'A4':
      default:
        return 'w-full max-w-[210mm] text-[14px] p-6 leading-relaxed';
    }
  };

  const getSlipTitle = () => {
    switch (slipType) {
      case 'LOT_TAG':
        return t('slips.lotLabel', 'DOCK LOT WEIGHMENT TAG');
      case 'BUYER_SALE_SLIP':
        return t('slips.saleSlip', 'COMMERCIAL SALE MEMORANDUM');
      case 'FISHERMAN_SETTLEMENT_SLIP':
        return t('slips.settlementSlip', 'FISHERMAN PROCEEDS VOUCHER');
    }
  };

  const slipTitle = getSlipTitle();
  const receiptPayload = {
    harbourName,
    slipTitle,
    referenceNo,
    timestampIso,
    widthCols: (printFormat === '58mm' ? 32 : 48) as 32 | 48,
    isReprint,
    items,
    summaryRows,
    qrPayload,
    statutoryFooter: resolvedFooter,
  };

  const whatsAppText = formatWhatsAppReceiptText(receiptPayload, locale);
  const whatsAppHref = buildWhatsAppShareUrl(whatsAppText, recipientPhoneE164);

  const handleCopyWhatsAppText = async (): Promise<void> => {
    try {
      await navigator.clipboard.writeText(whatsAppText);
      setCopiedWhatsApp(true);
      setTimeout(() => setCopiedWhatsApp(false), 2500);
    } catch (err) {
      void err;
    }
  };

  const handleDownloadPdf = (): void => {
    const bytes = buildDocksideSlipPdfBytes(receiptPayload, printFormat);
    const blob = new Blob([bytes.buffer as ArrayBuffer], { type: 'application/pdf' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${referenceNo.replace(/[^A-Za-z0-9_-]/g, '')}-${printFormat}.pdf`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  const handleDirectHardwarePrint = async (): Promise<void> => {
    setDirectPrintBusy(true);
    setDirectPrintFeedback(null);
    try {
      const res = printerCaps.usbAvailable
        ? await printEscPosOverWebUsb(receiptPayload)
        : printerCaps.serialAvailable
          ? await printEscPosOverWebSerial(receiptPayload)
          : await printEscPosOverBluetooth(receiptPayload);
      setDirectPrintFeedback({
        tone: 'ok',
        message: `Sent ${res.bytesWritten}B via ${res.transport.replace('_', ' ')} to ${res.deviceName}`,
      });
    } catch (err) {
      setDirectPrintFeedback({
        tone: 'err',
        message:
          err instanceof Error
            ? err.message
            : 'Direct thermal printing failed. Use Print or Download PDF.',
      });
    } finally {
      setDirectPrintBusy(false);
    }
  };

  return (
    <div
      data-testid="dockside-print-slip"
      data-print-format={printFormat}
      data-slip-type={slipType}
      className="dockside-thermal-slip font-mono bg-white text-black border border-neutral-300 relative print:border-none print:shadow-none shadow-sm rounded-none"
    >
      <div className={`dockside-thermal-sheet mx-auto ${getFormatClasses()}`}>
        {/* Watermark for reprints (clean monochrome banner on thermal printers) */}
        {isReprint && (
          <div
            aria-label="Reprint Warning"
            className="dockside-thermal-reprint absolute inset-0 pointer-events-none flex items-center justify-center overflow-hidden z-10"
          >
            <span className="text-red-700 font-extrabold text-2xl tracking-widest opacity-25 uppercase transform -rotate-25 border-4 border-dashed border-red-700 px-4 py-2 select-none">
              {t('slips.reprintWatermark', 'REPRINT — AUDITED COPY')}
            </span>
          </div>
        )}

        {/* Header */}
        <div className="dockside-thermal-header text-center border-b border-black pb-2 mb-2">
          <div className="dockside-thermal-title font-bold uppercase tracking-wider text-[13px]">{harbourName}</div>
          <div className="dockside-thermal-subtitle font-semibold text-[11px] mt-0.5">{slipTitle}</div>
          <div className="dockside-thermal-meta text-[10px] text-neutral-600 mt-0.5">REF: {referenceNo}</div>
          <div className="dockside-thermal-meta text-[9px] text-neutral-500">{new Date(timestampIso).toLocaleString('en-IN')}</div>
        </div>

        {/* Content Items */}
        <div className="dockside-thermal-items space-y-1 mb-2 border-b border-neutral-300 pb-2">
          {items.map((it, idx) => (
            <div key={idx} className="dockside-thermal-row flex justify-between items-baseline gap-2">
              <span className="dockside-thermal-label text-neutral-600 shrink-0">{it.label}:</span>
              <span className={`dockside-thermal-value text-right font-medium truncate ${it.highlight ? 'font-bold underline' : ''}`}>
                {it.value}
              </span>
            </div>
          ))}
        </div>

        {/* Financial Summaries if present */}
        {summaryRows.length > 0 && (
          <div className="dockside-thermal-summary space-y-1 mb-2 border-b border-black pb-2">
            {summaryRows.map((row, idx) => (
              <div
                key={idx}
                className={`dockside-thermal-row flex justify-between items-baseline gap-2 ${row.bold ? 'font-bold text-[12px]' : ''}`}
              >
                <span className="dockside-thermal-label">{row.label}</span>
                <span className="dockside-thermal-value">{row.value}</span>
              </div>
            ))}
          </div>
        )}

        {/* QR Code Validation */}
        <div className="dockside-thermal-qr flex flex-col items-center justify-center my-2 text-center">
          <QrCodeSvg
            value={qrPayload}
            size={printSpec.qrSizePx}
            title={`Slip QR: ${referenceNo}`}
          />
          <span className="dockside-thermal-qr-caption text-[8px] text-neutral-500 mt-1 uppercase tracking-tighter">
            SCAN TO VERIFY AUDIT HASH
          </span>
        </div>

        {/* Statutory Footer */}
        <div className="dockside-thermal-footer border-t border-neutral-300 pt-1 text-[8px] text-neutral-500 text-center leading-tight">
          {resolvedFooter}
        </div>
      </div>

      {/* Real-world Dockside Receipt Actions (Hidden during browser print) */}
      <div className="dockside-thermal-actions px-3 py-2.5 bg-[var(--bg-sunken)] border-t border-[var(--border-hair)] flex flex-wrap items-center justify-center gap-2 font-sans print:hidden">
        {onPrint && (
          <button
            type="button"
            onClick={onPrint}
            className="h-9 px-3.5 rounded-[var(--radius-control)] bg-[var(--brand)] text-[var(--brand-fg)] hover:bg-[var(--brand-hover)] inline-flex items-center gap-1.5 text-xs font-semibold transition-colors cursor-pointer"
          >
            <Printer className="w-3.5 h-3.5" />
            Print ({printFormat})
          </button>
        )}
        {printFormat !== 'A4' && (
          <button
            type="button"
            data-testid="slip-direct-thermal-btn"
            disabled={directPrintBusy}
            onClick={() => void handleDirectHardwarePrint()}
            title="Send ESC/POS directly to paired WebUSB, USB-Serial, or Bluetooth thermal printer"
            className="h-9 px-3.5 rounded-[var(--radius-control)] bg-[var(--bg-surface)] text-[var(--text-primary)] border border-[var(--control-border)] hover:border-[var(--brand)] inline-flex items-center gap-1.5 text-xs font-semibold transition-colors cursor-pointer disabled:opacity-50"
          >
            <Usb className="w-3.5 h-3.5 text-[var(--brand)]" />
            {directPrintBusy
              ? 'Sending…'
              : printerCaps.usbAvailable
                ? 'Direct WebUSB'
                : 'Direct USB/BT'}
          </button>
        )}
        <button
          type="button"
          data-testid="slip-download-pdf-btn"
          onClick={handleDownloadPdf}
          title={`Download formatted ${printFormat} PDF receipt`}
          className="h-9 px-3.5 rounded-[var(--radius-control)] bg-[var(--bg-surface)] text-[var(--text-primary)] border border-[var(--control-border)] hover:border-[var(--brand)] inline-flex items-center gap-1.5 text-xs font-semibold transition-colors cursor-pointer"
        >
          <FileDown className="w-3.5 h-3.5 text-[var(--brand)]" />
          Download PDF ({printFormat})
        </button>
        <a
          href={whatsAppHref}
          target="_blank"
          rel="noopener noreferrer"
          data-testid="slip-whatsapp-share-link"
          className="h-9 px-3.5 rounded-[var(--radius-control)] bg-[var(--brand-soft)] text-[var(--brand-soft-fg)] border border-[var(--navy-200)] hover:bg-[var(--navy-100)] inline-flex items-center gap-1.5 text-xs font-semibold transition-colors"
        >
          <MessageSquare className="w-3.5 h-3.5" />
          WhatsApp Receipt
        </a>
        <button
          type="button"
          data-testid="slip-copy-whatsapp-btn"
          onClick={() => void handleCopyWhatsAppText()}
          className="h-9 px-3 rounded-[var(--radius-control)] bg-[var(--bg-surface)] text-[var(--text-secondary)] border border-[var(--control-border)] hover:border-[var(--brand)] hover:text-[var(--text-primary)] inline-flex items-center gap-1 text-xs font-semibold transition-colors cursor-pointer"
        >
          {copiedWhatsApp ? (
            <>
              <Check className="w-3.5 h-3.5 text-[var(--brand)]" />
              Copied
            </>
          ) : (
            <>
              <Copy className="w-3.5 h-3.5" />
              Copy Text
            </>
          )}
        </button>
        {directPrintFeedback && (
          <div
            data-testid="slip-direct-print-feedback"
            className={`w-full text-center text-[11px] font-medium pt-1 ${
              directPrintFeedback.tone === 'ok'
                ? 'text-[var(--brand)]'
                : 'text-[var(--warning)]'
            }`}
          >
            {directPrintFeedback.message}
          </div>
        )}
      </div>
    </div>
  );
};
