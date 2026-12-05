export type ThermalPrintFormat = '58mm' | '80mm' | 'A4';

export interface ThermalPrintSpec {
  readonly format: ThermalPrintFormat;
  readonly pageWidthMm: number;
  readonly printableWidthMm: number;
  readonly marginMm: number;
  readonly pageSizeCss: string;
  readonly pageName: string;
  readonly qrSizePx: number;
}

export const THERMAL_PRINT_SPECS: Readonly<Record<ThermalPrintFormat, ThermalPrintSpec>> = {
  '58mm': {
    format: '58mm',
    pageWidthMm: 58,
    printableWidthMm: 53,
    marginMm: 0,
    pageSizeCss: '58mm auto',
    pageName: 'harbouros-thermal-58mm',
    qrSizePx: 100,
  },
  '80mm': {
    format: '80mm',
    pageWidthMm: 80,
    printableWidthMm: 72,
    marginMm: 0,
    pageSizeCss: '80mm auto',
    pageName: 'harbouros-thermal-80mm',
    qrSizePx: 120,
  },
  A4: {
    format: 'A4',
    pageWidthMm: 210,
    printableWidthMm: 185,
    marginMm: 10,
    pageSizeCss: 'A4 portrait',
    pageName: 'harbouros-voucher-a4',
    qrSizePx: 136,
  },
};

export function getThermalPrintSpec(format: ThermalPrintFormat): ThermalPrintSpec {
  return THERMAL_PRINT_SPECS[format];
}

/**
 * Generates an explicit @page CSS rule matching the currently active thermal roll
 * (58mm / 80mm) or A4 voucher format so browser print dialogs and ESC/POS OS drivers
 * automatically configure exact paper width and zero thermal roll margins.
 */
export function buildThermalPageCss(format: ThermalPrintFormat): string {
  const spec = getThermalPrintSpec(format);
  return `@media print { @page { size: ${spec.pageSizeCss}; margin: ${spec.marginMm}mm; } }`;
}

const STYLE_ELEMENT_ID = 'harbouros-thermal-page-style';
const HTML_DATA_ATTR = 'data-dock-print-format';

/**
 * Synchronizes document-level print metadata and the dynamic @page rule while a
 * DocksidePrintSlip is mounted, restoring clean defaults on unmount.
 */
export function syncThermalPrintEnvironment(format: ThermalPrintFormat): () => void {
  if (typeof document === 'undefined') {
    return () => {
      // No-op outside browser DOM
    };
  }

  const rootEl = document.documentElement;
  rootEl.setAttribute(HTML_DATA_ATTR, format);

  let styleEl = document.getElementById(STYLE_ELEMENT_ID) as HTMLStyleElement | null;
  if (!styleEl) {
    styleEl = document.createElement('style');
    styleEl.id = STYLE_ELEMENT_ID;
    document.head.appendChild(styleEl);
  }
  styleEl.textContent = buildThermalPageCss(format);

  return () => {
    rootEl.removeAttribute(HTML_DATA_ATTR);
    const existing = document.getElementById(STYLE_ELEMENT_ID);
    if (existing) {
      existing.remove();
    }
  };
}
