/**
 * HarbourOS Business Day utilities.
 *
 * Kerala harbours run auctions at 05:00 IST (23:30 UTC the previous calendar day).
 * Every statutory validity check, trawl-ban boundary, payout batch code, policy
 * effective date, ledger anchor, and report date range MUST resolve against the
 * tenant's configured IANA timezone (default: 'Asia/Kolkata'), never UTC slice(0, 10).
 */

export const DEFAULT_HARBOUR_TIMEZONE = 'Asia/Kolkata';
export const MAX_REPORT_RANGE_DAYS = 92;

const YMD_RE = /^\d{4}-\d{2}-\d{2}$/;

const formatterCache = new Map<string, Intl.DateTimeFormat>();

function getYmdFormatter(timeZone: string): Intl.DateTimeFormat {
  const key = timeZone.trim() || DEFAULT_HARBOUR_TIMEZONE;
  let fmt = formatterCache.get(key);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-CA', {
      timeZone: key,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    });
    formatterCache.set(key, fmt);
  }
  return fmt;
}

/**
 * Returns the canonical harbour business date (`YYYY-MM-DD`) in `tenantTz`.
 * If `nowIso` is already a bare `YYYY-MM-DD` date string, returns it unchanged.
 */
export function businessDate(
  nowIso?: string | Date | null,
  tenantTz: string = DEFAULT_HARBOUR_TIMEZONE
): string {
  if (typeof nowIso === 'string' && YMD_RE.test(nowIso.trim())) {
    return nowIso.trim();
  }
  const date =
    nowIso instanceof Date
      ? nowIso
      : typeof nowIso === 'string' && nowIso.trim().length > 0
        ? new Date(nowIso)
        : new Date();
  if (Number.isNaN(date.getTime())) {
    throw new Error(`Invalid timestamp for businessDate: "${String(nowIso)}"`);
  }
  const tz = (tenantTz || DEFAULT_HARBOUR_TIMEZONE).trim();
  const formatted = getYmdFormatter(tz).format(date);
  if (!YMD_RE.test(formatted)) {
    const parts = getYmdFormatter(tz).formatToParts(date);
    const y = parts.find((p) => p.type === 'year')?.value ?? '1970';
    const m = parts.find((p) => p.type === 'month')?.value ?? '01';
    const d = parts.find((p) => p.type === 'day')?.value ?? '01';
    return `${y}-${m}-${d}`;
  }
  return formatted;
}

/**
 * Compact `YYYYMMDD` date stamp in the tenant's timezone (used for payout batch codes, etc.).
 */
export function businessDateCompact(
  nowIso?: string | Date | null,
  tenantTz: string = DEFAULT_HARBOUR_TIMEZONE
): string {
  return businessDate(nowIso, tenantTz).replace(/-/g, '');
}

/**
 * Computes timezone offset in milliseconds (local - UTC) at a given UTC instant.
 */
function getTimezoneOffsetMs(utcMs: number, timeZone: string): number {
  const date = new Date(utcMs);
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date);
  const get = (type: Intl.DateTimeFormatPartTypes) =>
    Number(parts.find((p) => p.type === type)?.value ?? '0');
  const localAsUtc = Date.UTC(
    get('year'),
    get('month') - 1,
    get('day'),
    get('hour'),
    get('minute'),
    get('second')
  );
  return localAsUtc - Math.floor(utcMs / 1000) * 1000;
}

/**
 * Converts a local business date `YYYY-MM-DD` in `tenantTz` into exact UTC ISO
 * start (`00:00:00.000` local) and end (`23:59:59.999` local) timestamps.
 */
export function businessDayUtcBounds(
  ymd: string,
  tenantTz: string = DEFAULT_HARBOUR_TIMEZONE
): { readonly startIso: string; readonly endIso: string } {
  if (!YMD_RE.test(ymd)) {
    throw new Error(`Invalid YYYY-MM-DD business date: "${ymd}"`);
  }
  const [y, m, d] = ymd.split('-').map(Number);
  const tz = (tenantTz || DEFAULT_HARBOUR_TIMEZONE).trim();

  // Start of day: local 00:00:00.000
  const approxStartUtc = Date.UTC(y!, m! - 1, d!, 0, 0, 0, 0);
  const startOffset1 = getTimezoneOffsetMs(approxStartUtc, tz);
  const startUtcMs = approxStartUtc - startOffset1;
  const startOffset2 = getTimezoneOffsetMs(startUtcMs, tz);
  const exactStartUtcMs = approxStartUtc - startOffset2;

  // Next day start minus 1ms
  const nextYmd = addBusinessDateDays(ymd, 1);
  const [ny, nm, nd] = nextYmd.split('-').map(Number);
  const approxNextUtc = Date.UTC(ny!, nm! - 1, nd!, 0, 0, 0, 0);
  const nextOffset1 = getTimezoneOffsetMs(approxNextUtc, tz);
  const nextUtcMs = approxNextUtc - nextOffset1;
  const nextOffset2 = getTimezoneOffsetMs(nextUtcMs, tz);
  const exactEndUtcMs = approxNextUtc - nextOffset2 - 1;

  return {
    startIso: new Date(exactStartUtcMs).toISOString(),
    endIso: new Date(exactEndUtcMs).toISOString(),
  };
}

export function addBusinessDateDays(ymd: string, days: number): string {
  if (!YMD_RE.test(ymd)) {
    throw new Error(`Invalid YYYY-MM-DD date: "${ymd}"`);
  }
  const [y, m, d] = ymd.split('-').map(Number);
  const dt = new Date(Date.UTC(y!, m! - 1, d! + days));
  const yy = String(dt.getUTCFullYear()).padStart(4, '0');
  const mm = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(dt.getUTCDate()).padStart(2, '0');
  return `${yy}-${mm}-${dd}`;
}

export function diffBusinessDateDays(fromYmd: string, toYmd: string): number {
  if (!YMD_RE.test(fromYmd) || !YMD_RE.test(toYmd)) {
    throw new Error(`Invalid YYYY-MM-DD range: "${fromYmd}".."${toYmd}"`);
  }
  const [fy, fm, fd] = fromYmd.split('-').map(Number);
  const [ty, tm, td] = toYmd.split('-').map(Number);
  const fromUtc = Date.UTC(fy!, fm! - 1, fd!);
  const toUtc = Date.UTC(ty!, tm! - 1, td!);
  return Math.round((toUtc - fromUtc) / 86_400_000);
}

export function isValidYmd(value: string): boolean {
  if (!YMD_RE.test(value)) return false;
  const [y, m, d] = value.split('-').map(Number);
  const dt = new Date(Date.UTC(y!, m! - 1, d!));
  return (
    dt.getUTCFullYear() === y &&
    dt.getUTCMonth() + 1 === m &&
    dt.getUTCDate() === d
  );
}

export interface ValidatedBusinessDateRange {
  readonly fromDate: string;
  readonly toDate: string;
  readonly fromIso: string;
  readonly toIso: string;
  readonly spanDays: number;
  readonly timezone: string;
}

export function resolveReportBusinessDateRange(params: {
  readonly from?: string | undefined;
  readonly to?: string | undefined;
  readonly tenantTz?: string | undefined;
  readonly maxDays?: number | undefined;
  readonly defaultWindowDays?: number | undefined;
  readonly nowIso?: string | undefined;
}):
  | { readonly ok: true; readonly range: ValidatedBusinessDateRange }
  | { readonly ok: false; readonly message: string } {
  const tz = (params.tenantTz || DEFAULT_HARBOUR_TIMEZONE).trim();
  const maxDays = params.maxDays ?? MAX_REPORT_RANGE_DAYS;
  const todayYmd = businessDate(params.nowIso ?? new Date().toISOString(), tz);

  const normalizeInput = (raw: string | undefined): string | undefined => {
    if (!raw || !raw.trim()) return undefined;
    const trimmed = raw.trim();
    if (YMD_RE.test(trimmed)) return trimmed;
    const parsed = new Date(trimmed);
    if (Number.isNaN(parsed.getTime())) return '__INVALID__';
    return businessDate(parsed, tz);
  };

  const normFrom = normalizeInput(params.from);
  const normTo = normalizeInput(params.to);

  if (normFrom === '__INVALID__' || normTo === '__INVALID__') {
    return {
      ok: false,
      message: 'Invalid report date format. Provide YYYY-MM-DD business dates for from and to.',
    };
  }
  if ((normFrom && !isValidYmd(normFrom)) || (normTo && !isValidYmd(normTo))) {
    return {
      ok: false,
      message: 'Invalid calendar date in from/to parameters.',
    };
  }

  const toDate = normTo ?? todayYmd;
  const defaultSpan = Math.min(maxDays - 1, params.defaultWindowDays ?? 30);
  const fromDate = normFrom ?? addBusinessDateDays(toDate, -defaultSpan);

  const delta = diffBusinessDateDays(fromDate, toDate);
  if (delta < 0) {
    return {
      ok: false,
      message: `Report date range is inverted: from (${fromDate}) must be on or before to (${toDate}).`,
    };
  }
  const spanDays = delta + 1;
  if (spanDays > maxDays) {
    return {
      ok: false,
      message: `Report date range spans ${spanDays} days, exceeding the maximum allowed ${maxDays}-day window.`,
    };
  }

  const startBounds = businessDayUtcBounds(fromDate, tz);
  const endBounds = businessDayUtcBounds(toDate, tz);

  return {
    ok: true,
    range: {
      fromDate,
      toDate,
      fromIso: startBounds.startIso,
      toIso: endBounds.endIso,
      spanDays,
      timezone: tz,
    },
  };
}
