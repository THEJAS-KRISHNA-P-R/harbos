import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  CheckCircle2,
  AlertTriangle,
  OctagonAlert,
  Info,
  X,
  Inbox,
  Loader2,
  Wifi,
  WifiOff,
  Delete,
  PanelLeftClose,
  PanelLeftOpen,
  Menu,
} from 'lucide-react';
import {
  HarbourCrestIcon,
  DockScaleIcon,
  AuctionGavelBellIcon,
  BuyerCrateEscrowIcon,
  FisherVesselPassbookIcon,
  ThermometerFishGradeIcon,
  HarbourLedgerVaultIcon,
  StatutorySealIcon,
  PelagicFishIcon,
  TrawlerVesselIcon,
  type CustomIconProps,
} from './custom-icons.tsx';
import {
  MaritimeCrestSvgEmblem,
  HarbourQuayDawnSvgDecor,
  DocksideWeighingScaleSvgDecor,
  AuctionPitAmphitheatreSvgDecor,
  StatutoryLedgerWaterfallSvgDecor,
  ColdChainInspectorSvgDecor,
  type SvgDecorProps,
} from './svg-decor.tsx';
import {
  SpeciesGlyphSprite,
  SpeciesGlyph,
  resolveSpeciesGlyphId,
  DawnHarbourHeroScene,
  WorkspaceHeaderIllustration,
  MomentIllustrationScene,
  type KeralaSpeciesGlyphId,
  type MomentIllustrationVariant,
} from './illustrations/index.tsx';
import { extractManglishName, humanizeCode } from '@web/lib/ui-formatters.ts';
import {
  computeVirtualWindow,
  DEFAULT_VIRTUAL_OVERSCAN,
  DEFAULT_VIRTUAL_ROW_HEIGHT,
  DEFAULT_VIRTUAL_THRESHOLD,
} from '@web/lib/table-window.ts';
import {
  Skeleton,
  SkeletonMetric,
  SkeletonCard,
  SkeletonList,
  SkeletonListRow,
  SkeletonCardGrid,
  SkeletonTable,
  PerformanceDashboardSkeleton,
  WorkspaceSkeleton,
  type SkeletonProps,
  type SkeletonTone,
  type SkeletonVariant,
  type SkeletonListProps,
  type SkeletonListRowProps,
  type SkeletonCardGridProps,
} from './Skeleton.tsx';
import {
  resolveSkeletonRowCount,
  shouldShowWorkspaceSkeleton,
  type SkeletonCardGridColumns,
  type SkeletonCardGridVariant,
  type SkeletonListVariant,
  type SkeletonRowColumnKind,
  type WorkspaceSkeletonKind,
} from './skeleton-layout.ts';
import {
  TopProgressBar,
  type TopProgressBarProps,
} from './TopProgressBar.tsx';
import {
  ErrorBoundary,
  type ErrorBoundaryFallbackProps,
  type ErrorBoundaryProps,
  type ErrorBoundarySecondaryAction,
} from './ErrorBoundary.tsx';

export {
  humanizeCode,
  TopProgressBar,
  type TopProgressBarProps,
  ErrorBoundary,
  type ErrorBoundaryProps,
  type ErrorBoundaryFallbackProps,
  type ErrorBoundarySecondaryAction,
  Skeleton,
  SkeletonMetric,
  SkeletonCard,
  SkeletonList,
  SkeletonListRow,
  SkeletonCardGrid,
  SkeletonTable,
  PerformanceDashboardSkeleton,
  WorkspaceSkeleton,
  shouldShowWorkspaceSkeleton,
  type SkeletonProps,
  type SkeletonTone,
  type SkeletonVariant,
  type SkeletonListProps,
  type SkeletonListRowProps,
  type SkeletonListVariant,
  type SkeletonRowColumnKind,
  type SkeletonCardGridProps,
  type SkeletonCardGridVariant,
  type SkeletonCardGridColumns,
  type WorkspaceSkeletonKind,
  HarbourCrestIcon,
  DockScaleIcon,
  AuctionGavelBellIcon,
  BuyerCrateEscrowIcon,
  FisherVesselPassbookIcon,
  ThermometerFishGradeIcon,
  HarbourLedgerVaultIcon,
  StatutorySealIcon,
  PelagicFishIcon,
  TrawlerVesselIcon,
  type CustomIconProps,
  MaritimeCrestSvgEmblem,
  HarbourQuayDawnSvgDecor,
  DocksideWeighingScaleSvgDecor,
  AuctionPitAmphitheatreSvgDecor,
  StatutoryLedgerWaterfallSvgDecor,
  ColdChainInspectorSvgDecor,
  type SvgDecorProps,
  SpeciesGlyphSprite,
  SpeciesGlyph,
  resolveSpeciesGlyphId,
  DawnHarbourHeroScene,
  WorkspaceHeaderIllustration,
  MomentIllustrationScene,
  type KeralaSpeciesGlyphId,
  type MomentIllustrationVariant,
};

/* ============================================================================
 * 1. Button & IconButton (Crisp architectural control geometry: --radius-control)
 * ============================================================================ */
export type ButtonVariant = 'primary' | 'secondary' | 'outline' | 'danger' | 'ghost';
export type ButtonSize = 'sm' | 'md' | 'dock';

export interface ButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: ButtonSize;
  loading?: boolean;
  icon?: React.ReactNode;
}

export const Button: React.FC<ButtonProps> = ({
  variant = 'primary',
  size = 'md',
  loading = false,
  icon,
  children,
  className = '',
  disabled,
  type = 'button',
  ...rest
}) => {
  const sizeClasses: Record<ButtonSize, string> = {
    sm: 'h-7.5 px-2.5 text-[12px] rounded-[var(--radius-control)]',
    md: 'h-8.5 px-3.5 text-[12.5px] rounded-[var(--radius-control)]',
    dock: 'h-9.5 px-4 text-[13px] rounded-[var(--radius-control)]',
  };

  const variantClasses: Record<ButtonVariant, string> = {
    primary:
      'bg-[var(--brand)] text-[var(--brand-fg)] border border-transparent hover:bg-[var(--brand-hover)] shadow-[var(--shadow-btn-primary)]',
    secondary:
      'bg-[var(--brand-soft)] text-[var(--brand)] border border-transparent hover:bg-[var(--navy-100)]',
    outline:
      'bg-[var(--btn-surface)] text-[var(--text-primary)] border border-[var(--control-border)] hover:bg-[var(--btn-surface-hover)] hover:border-[var(--navy-300)] hover:text-[var(--brand)] shadow-[var(--shadow-btn)]',
    danger:
      'bg-[var(--danger)] text-[var(--brand-fg)] border border-transparent hover:opacity-90 shadow-[var(--shadow-btn-primary)]',
    ghost:
      'bg-transparent text-[var(--text-secondary)] border border-transparent hover:bg-[var(--tint-hover)] hover:text-[var(--text-primary)]',
  };

  return (
    <button
      type={type}
      disabled={disabled || loading}
      className={`inline-flex items-center justify-center gap-1.5 font-semibold tracking-[-0.01em] whitespace-nowrap transition-all duration-[150ms] active:translate-y-[0.5px] cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed ${sizeClasses[size]} ${variantClasses[variant]} ${className}`}
      {...rest}
    >
      {loading ? <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" aria-hidden="true" /> : icon}
      <span>{children}</span>
    </button>
  );
};

export interface IconButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  label: string;
  icon: React.ReactNode;
  variant?: ButtonVariant;
}

export const IconButton: React.FC<IconButtonProps> = ({
  label,
  icon,
  variant = 'outline',
  className = '',
  type = 'button',
  ...rest
}) => {
  const variantClasses: Record<ButtonVariant, string> = {
    primary: 'bg-[var(--brand)] text-[var(--brand-fg)] border border-transparent shadow-[var(--shadow-btn-primary)]',
    secondary: 'bg-[var(--brand-soft)] text-[var(--brand)] border border-transparent hover:bg-[var(--navy-100)]',
    outline: 'bg-[var(--btn-surface)] text-[var(--text-primary)] border border-[var(--control-border)] hover:border-[var(--navy-300)] hover:text-[var(--brand)] hover:bg-[var(--btn-surface-hover)] shadow-[var(--shadow-btn)]',
    danger: 'bg-[var(--danger-bg)] text-[var(--danger-fg)] border border-[var(--danger)]/30',
    ghost: 'bg-transparent text-[var(--text-secondary)] border border-transparent hover:bg-[var(--tint-hover)] hover:text-[var(--text-primary)]',
  };

  return (
    <button
      type={type}
      aria-label={label}
      title={label}
      className={`w-8 h-8 rounded-[var(--radius-control)] inline-flex items-center justify-center transition-all active:translate-y-[0.5px] cursor-pointer ${variantClasses[variant]} ${className}`}
      {...rest}
    >
      {icon}
    </button>
  );
};

/* ============================================================================
 * 2. Input, NumberInput, Select, Checkbox (--radius-control: 10px, --border-strong)
 * ============================================================================ */
export interface InputProps extends React.InputHTMLAttributes<HTMLInputElement> {
  label: string;
  hint?: string;
  error?: string;
  mono?: boolean;
  dockSize?: boolean;
}

export const Input: React.FC<InputProps> = ({
  label,
  hint,
  error,
  mono = false,
  dockSize = false,
  id,
  className = '',
  ...rest
}) => {
  const inputId = id ?? `input-${label.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`;
  const heightClass = dockSize
    ? 'h-9 text-[13px] px-2.5'
    : 'h-8 text-[12.5px] px-2.5';

  return (
    <div className="flex flex-col gap-1">
      <label
        htmlFor={inputId}
        className="text-[11.5px] font-medium text-[var(--text-secondary)]"
      >
        {label}
      </label>
      <input
        id={inputId}
        aria-invalid={Boolean(error)}
        aria-describedby={error ? `${inputId}-error` : hint ? `${inputId}-hint` : undefined}
        className={`w-full rounded-[var(--radius-control)] bg-[var(--bg-surface)] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] border transition-all focus:outline-none focus:ring-2 focus:ring-[var(--brand)]/15 ${
          error
            ? 'border-[var(--danger)] focus:border-[var(--danger)]'
            : 'border-[var(--control-border)] hover:border-[var(--navy-400)] focus:border-[var(--brand)]'
        } ${heightClass} ${mono ? 'font-mono-code tabular-nums' : ''} ${className}`}
        {...rest}
      />
      {error ? (
        <p id={`${inputId}-error`} className="text-[11px] font-medium text-[var(--danger-fg)]" role="alert">
          {error}
        </p>
      ) : hint ? (
        <p id={`${inputId}-hint`} className="text-[11px] text-[var(--text-muted)]">
          {hint}
        </p>
      ) : null}
    </div>
  );
};

export const NumberInput: React.FC<InputProps> = (props) => (
  <Input type="number" mono {...props} />
);

export interface SelectOption {
  value: string;
  label: string;
}

export interface SelectProps extends React.SelectHTMLAttributes<HTMLSelectElement> {
  label: string;
  options: ReadonlyArray<SelectOption>;
  dockSize?: boolean | undefined;
  pill?: boolean | undefined;
}

export const Select: React.FC<SelectProps> = ({
  label,
  options,
  dockSize = false,
  pill = false,
  id,
  className = '',
  ...rest
}) => {
  const selectId = id ?? `select-${(label || 'control').toLowerCase().replace(/[^a-z0-9]+/g, '-')}`;
  const heightClass = dockSize
    ? 'h-9 text-[12.5px] font-medium px-2.5'
    : 'h-8 text-[12px] font-medium px-2.5';
  const radiusClass = 'rounded-[var(--radius-control)]';

  return (
    <div className="flex flex-col gap-1">
      {label ? (
        <label
          htmlFor={selectId}
          className="text-[11.5px] font-medium text-[var(--text-secondary)]"
        >
          {label}
        </label>
      ) : null}
      <select
        id={selectId}
        className={`w-full ${radiusClass} bg-[var(--bg-surface)] text-[var(--text-primary)] border border-[var(--control-border)] hover:border-[var(--brand)] focus:outline-none focus:border-[var(--brand)] focus:ring-2 focus:ring-[var(--brand)]/15 transition-all cursor-pointer ${heightClass} ${className}`}
        {...rest}
      >
        {options.map((opt) => (
          <option key={opt.value} value={opt.value}>
            {opt.label}
          </option>
        ))}
      </select>
    </div>
  );
};

export interface CheckboxProps extends React.InputHTMLAttributes<HTMLInputElement> {
  label: string;
}

export const Checkbox: React.FC<CheckboxProps> = ({ label, id, ...rest }) => {
  const cbId = id ?? `cb-${label.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`;
  return (
    <label htmlFor={cbId} className="inline-flex items-center gap-2.5 cursor-pointer select-none">
      <input
        id={cbId}
        type="checkbox"
        className="w-4 h-4 rounded-[4px] border border-[var(--border-strong)] accent-[var(--brand)]"
        {...rest}
      />
      <span className="text-sm text-[var(--text-primary)] font-medium">{label}</span>
    </label>
  );
};

/* ============================================================================
 * 3. Card (§11.2 — --bg-surface, 1px --border-hair, 16px radius, flat, rich hierarchy)
 * ============================================================================ */
export interface CardProps {
  title?: string;
  subtitle?: string;
  kicker?: string;
  stepBadge?: string;
  icon?: React.ReactNode;
  actions?: React.ReactNode;
  children: React.ReactNode;
  className?: string;
  sunkenFooter?: React.ReactNode;
  loading?: boolean;
  loadingLayout?: 'lines' | 'list' | 'cards' | 'table';
  loadingLabel?: string;
}

export const Card: React.FC<CardProps> = ({
  title,
  subtitle,
  actions,
  children,
  className = '',
  sunkenFooter,
  loading = false,
  loadingLayout = 'lines',
  loadingLabel = 'Loading section…',
}) => {
  return (
    <section
      className={`bg-[var(--bg-surface)] border border-[var(--border-hair)] rounded-[var(--radius-card)] shadow-[var(--shadow-card)] overflow-hidden ${className}`}
    >
      {(title || actions) && (
        <header className="px-4 py-3 bg-[var(--bg-surface)] border-b border-[var(--border-hair)] flex flex-wrap items-start sm:items-center justify-between gap-2 sm:gap-3">
          <div className="min-w-[160px] flex-1">
            {title && (
              <h3 className="text-[13.5px] leading-5 font-semibold text-[var(--text-primary)] tracking-[-0.015em]">
                {title}
              </h3>
            )}
            {subtitle && (
              <p className="text-[11.5px] text-[var(--text-muted)] mt-0.5 leading-snug">{subtitle}</p>
            )}
          </div>
          {actions && <div className="flex flex-wrap items-center gap-1.5 shrink-0 max-w-full">{actions}</div>}
        </header>
      )}
      <div className="p-4">
        {loading ? (
          <div role="status" aria-busy="true" aria-label={loadingLabel}>
            <span className="sr-only">{loadingLabel}</span>
            {loadingLayout === 'list' ? (
              <SkeletonList items={3} variant="activity" surface="sunken" />
            ) : loadingLayout === 'cards' ? (
              <SkeletonCardGrid count={4} columns={2} variant="selectable" />
            ) : loadingLayout === 'table' ? (
              <SkeletonTable rows={3} columns={4} />
            ) : (
              <Skeleton variant="text" lines={3} />
            )}
          </div>
        ) : (
          children
        )}
      </div>
      {sunkenFooter && (
        <footer className="px-4 py-2.5 bg-[var(--bg-tint)]/75 border-t border-[var(--border-hair)] text-xs text-[var(--text-secondary)]">
          {sunkenFooter}
        </footer>
      )}
    </section>
  );
};

/* ============================================================================
 * 4. Badge / StatusPill (Restrained architectural status chips — zero-pill discipline)
 * ============================================================================ */
export type BadgeTone = 'ok' | 'warn' | 'danger' | 'info' | 'neutral';

export interface BadgeProps {
  tone?: BadgeTone | undefined;
  label: string;
  code?: string | undefined;
  className?: string | undefined;
}

export const Badge: React.FC<BadgeProps> = ({
  tone = 'info',
  label,
  code,
  className = '',
}) => {
  const toneConfig: Record<BadgeTone, { style: string; icon: React.ReactNode }> = {
    ok: {
      style: 'bg-[var(--decor-aqua-soft)] text-[var(--decor-aqua)] border-[var(--status-ok-border)]',
      icon: <CheckCircle2 className="w-3 h-3 shrink-0" aria-hidden="true" />,
    },
    warn: {
      style: 'bg-[var(--warning-bg)] text-[var(--warning)] border-[var(--warning)]/30',
      icon: <AlertTriangle className="w-3 h-3 shrink-0" aria-hidden="true" />,
    },
    danger: {
      style: 'bg-[var(--danger-bg)] text-[var(--danger-fg)] border-[var(--danger)]/30',
      icon: <OctagonAlert className="w-3 h-3 shrink-0" aria-hidden="true" />,
    },
    info: {
      style: 'bg-[var(--brand-soft)] text-[var(--brand-soft-fg)] border-[var(--navy-200)]',
      icon: null,
    },
    neutral: {
      style: 'bg-[var(--bg-sunken)] text-[var(--text-secondary)] border-[var(--border-hair)]',
      icon: null,
    },
  };

  const current = toneConfig[tone];

  return (
    <span
      className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded-[var(--radius-chip)] border text-[10.5px] leading-4 font-semibold tabular-nums whitespace-nowrap shrink-0 max-w-full overflow-hidden ${current.style} ${className}`}
    >
      {current.icon}
      <span className="truncate">{humanizeCode(label)}</span>
      {code && <span className="font-mono-code opacity-80 truncate">· {code}</span>}
    </span>
  );
};

export const StatusPill = Badge;

/* ============================================================================
 * 5. Metric (Swiggy Partner KPI Tile — pure white elevated card, bold tabular figures)
 * ============================================================================ */
export interface MetricProps {
  label: string;
  value: string;
  unit?: string;
  sublabel?: string;
  formulaCue?: string;
  featured?: boolean;
  borderless?: boolean;
  icon?: React.ReactNode;
  status?: { tone: BadgeTone; label: string };
  action?: React.ReactNode;
}

export const Metric: React.FC<MetricProps> = ({
  label,
  value,
  unit,
  sublabel,
  borderless = false,
  status,
  action,
}) => {
  return (
    <div
      className={`flex flex-col justify-between gap-1 min-w-0 ${
        borderless
          ? 'px-4 py-3.5'
          : 'rounded-[var(--radius-card)] px-4 py-3.5 border border-[var(--border-hair)] bg-[var(--bg-surface)] shadow-[var(--shadow-card)]'
      }`}
    >
      <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1 min-w-0">
        <span className="text-[11.5px] font-medium text-[var(--text-muted)] leading-snug truncate">
          {label}
        </span>
        {status && <Badge tone={status.tone} label={status.label} className="shrink-0" />}
      </div>
      <div className="flex items-baseline gap-1.5 min-w-0">
        <span className="text-[20px] sm:text-[22px] leading-tight font-bold text-[var(--text-primary)] tabular-nums tracking-[-0.025em] truncate">
          {value}
        </span>
        {unit && (
          <span className="text-[11px] font-medium text-[var(--text-muted)] shrink-0">
            {unit}
          </span>
        )}
      </div>
      {(sublabel || action) && (
        <div className="flex items-center justify-between gap-2 pt-0.5">
          {sublabel && (
            <p className="text-[11.5px] text-[var(--text-muted)] truncate">{sublabel}</p>
          )}
          {action}
        </div>
      )}
    </div>
  );
};

/* ============================================================================
 * 5b. WorkflowStepStrip (Interactive Visual Cue Bar for Multi-Step Harbour Flows)
 * ============================================================================ */
export interface WorkflowStepItem {
  step: string;
  title: string;
  detail: string;
  active?: boolean;
  done?: boolean;
  badge?: string;
  onClick?: () => void;
}

export const WorkflowStepStrip: React.FC<{
  steps: ReadonlyArray<WorkflowStepItem>;
}> = ({ steps }) => {
  return (
    <div
      aria-label="Operational Workflow Steps"
      className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3"
    >
      {steps.map((item) => {
        const isInteractive = Boolean(item.onClick);
        const Tag = isInteractive ? 'button' : 'div';
        return (
          <Tag
            key={item.step}
            {...(isInteractive ? { type: 'button' as const, onClick: item.onClick } : {})}
            className={`p-4 rounded-[var(--radius-card)] border text-left flex flex-col justify-between gap-2.5 shadow-[var(--shadow-card)] transition-all ${
              item.active
                ? 'bg-[var(--brand-soft)]/70 border-[var(--brand)] ring-1 ring-[var(--brand)]/15'
                : 'bg-[var(--bg-surface)] border-[var(--border-hair)] hover:border-[var(--navy-300)] hover:shadow-[var(--shadow-card-hover)]'
            } ${isInteractive ? 'cursor-pointer active:scale-[0.99]' : ''}`}
          >
            <div className="flex items-center justify-between gap-2 w-full">
              <span
                className={`inline-flex items-center px-2 py-0.5 rounded-[var(--radius-chip)] text-[10px] font-bold uppercase whitespace-nowrap shrink-0 ${
                  item.active
                    ? 'bg-[var(--brand)] text-[var(--brand-fg)]'
                    : item.done
                    ? 'bg-[var(--brand-soft)] text-[var(--brand-soft-fg)]'
                    : 'bg-[var(--bg-sunken)] text-[var(--text-secondary)]'
                }`}
              >
                {item.step}
              </span>
              {item.badge ? (
                <span className="text-[11px] font-mono-code font-semibold text-[var(--text-muted)] whitespace-nowrap shrink-0">
                  {item.badge}
                </span>
              ) : item.done ? (
                <CheckCircle2 className="w-3.5 h-3.5 text-[var(--decor-aqua)] shrink-0" aria-hidden="true" />
              ) : null}
            </div>
            <div>
              <div className="text-sm font-bold text-[var(--text-primary)]">{item.title}</div>
              <div className="text-xs text-[var(--text-secondary)] mt-0.5 leading-relaxed">{item.detail}</div>
            </div>
          </Tag>
        );
      })}
    </div>
  );
};

/* ============================================================================
 * 6. DataTable (Sticky header on --bg-sunken, row actions, empty/loading/error)
 * ============================================================================ */
export interface DataTableColumn<T> {
  key: string;
  header: string;
  align?: 'left' | 'right';
  mono?: boolean;
  render: (row: T) => React.ReactNode;
}

export interface DataTableProps<T> {
  caption?: string;
  columns: ReadonlyArray<DataTableColumn<T>>;
  rows: ReadonlyArray<T>;
  getRowKey: (row: T) => string;
  loading?: boolean;
  error?: string | null;
  emptyTitle?: string;
  emptyDescription?: string;
  onRowClick?: (row: T) => void;
  /** Optional multi-select state & handlers for bulk action toolbars */
  selectedRowKeys?: ReadonlySet<string> | undefined;
  onToggleRowSelection?: ((rowKey: string) => void) | undefined;
  onToggleSelectAll?: ((visibleRowKeys: ReadonlyArray<string>) => void) | undefined;
  selectionAriaLabel?: string | undefined;
  /** Row count above which smooth scroll windowing activates (default: 60) */
  virtualizeThreshold?: number | undefined;
  /** Estimated row height in px used for scroll window math (default: 48) */
  estimatedRowHeightPx?: number | undefined;
  /** Max viewport height in px when virtualized (default: 560) */
  maxViewportHeightPx?: number | undefined;
}

export function DataTable<T>({
  caption,
  columns,
  rows,
  getRowKey,
  loading = false,
  error = null,
  emptyTitle = 'No statutory records found',
  emptyDescription = 'Adjust the active filter criteria or record a new harbour transaction.',
  onRowClick,
  selectedRowKeys,
  onToggleRowSelection,
  onToggleSelectAll,
  selectionAriaLabel = 'Select row',
  virtualizeThreshold = DEFAULT_VIRTUAL_THRESHOLD,
  estimatedRowHeightPx = DEFAULT_VIRTUAL_ROW_HEIGHT,
  maxViewportHeightPx = 560,
}: DataTableProps<T>): React.ReactElement {
  const selectable = Boolean(selectedRowKeys && onToggleRowSelection);
  const visibleRowKeys = useMemo(() => rows.map(getRowKey), [rows, getRowKey]);
  const selectedVisibleCount = useMemo(
    () => (selectable ? visibleRowKeys.filter((k) => selectedRowKeys!.has(k)).length : 0),
    [selectable, visibleRowKeys, selectedRowKeys]
  );
  const allVisibleSelected =
    selectable && visibleRowKeys.length > 0 && selectedVisibleCount === visibleRowKeys.length;
  const someVisibleSelected =
    selectable && selectedVisibleCount > 0 && selectedVisibleCount < visibleRowKeys.length;

  const desktopSelectAllRef = useRef<HTMLInputElement>(null);
  const mobileSelectAllRef = useRef<HTMLInputElement>(null);
  const desktopScrollRef = useRef<HTMLDivElement>(null);
  const mobileScrollRef = useRef<HTMLDivElement>(null);
  const scrollRafRef = useRef<number | null>(null);
  const [desktopScrollTop, setDesktopScrollTop] = useState(0);
  const [mobileScrollTop, setMobileScrollTop] = useState(0);

  const isVirtualized = !loading && rows.length > virtualizeThreshold;

  const handleDesktopScroll = useCallback((e: React.UIEvent<HTMLDivElement>) => {
    const nextTop = e.currentTarget.scrollTop;
    if (scrollRafRef.current !== null) {
      cancelAnimationFrame(scrollRafRef.current);
    }
    scrollRafRef.current = requestAnimationFrame(() => {
      scrollRafRef.current = null;
      setDesktopScrollTop(nextTop);
    });
  }, []);

  const handleMobileScroll = useCallback((e: React.UIEvent<HTMLDivElement>) => {
    const nextTop = e.currentTarget.scrollTop;
    if (scrollRafRef.current !== null) {
      cancelAnimationFrame(scrollRafRef.current);
    }
    scrollRafRef.current = requestAnimationFrame(() => {
      scrollRafRef.current = null;
      setMobileScrollTop(nextTop);
    });
  }, []);

  useEffect(() => {
    return () => {
      if (scrollRafRef.current !== null) {
        cancelAnimationFrame(scrollRafRef.current);
      }
    };
  }, []);

  const desktopWindow = useMemo(
    () =>
      computeVirtualWindow({
        totalRows: rows.length,
        scrollTop: desktopScrollTop,
        viewportHeight: maxViewportHeightPx,
        rowHeight: estimatedRowHeightPx,
        overscan: DEFAULT_VIRTUAL_OVERSCAN,
        threshold: virtualizeThreshold,
      }),
    [rows.length, desktopScrollTop, maxViewportHeightPx, estimatedRowHeightPx, virtualizeThreshold]
  );

  const mobileWindow = useMemo(
    () =>
      computeVirtualWindow({
        totalRows: rows.length,
        scrollTop: mobileScrollTop,
        viewportHeight: maxViewportHeightPx,
        rowHeight: Math.max(estimatedRowHeightPx * 2, 96),
        overscan: DEFAULT_VIRTUAL_OVERSCAN,
        threshold: virtualizeThreshold,
      }),
    [rows.length, mobileScrollTop, maxViewportHeightPx, estimatedRowHeightPx, virtualizeThreshold]
  );

  const desktopSlice = useMemo(
    () => (desktopWindow.virtualized ? rows.slice(desktopWindow.startIndex, desktopWindow.endIndex) : rows),
    [rows, desktopWindow.virtualized, desktopWindow.startIndex, desktopWindow.endIndex]
  );

  const mobileSlice = useMemo(
    () => (mobileWindow.virtualized ? rows.slice(mobileWindow.startIndex, mobileWindow.endIndex) : rows),
    [rows, mobileWindow.virtualized, mobileWindow.startIndex, mobileWindow.endIndex]
  );

  useEffect(() => {
    if (desktopSelectAllRef.current) {
      desktopSelectAllRef.current.indeterminate = someVisibleSelected;
    }
    if (mobileSelectAllRef.current) {
      mobileSelectAllRef.current.indeterminate = someVisibleSelected;
    }
  }, [someVisibleSelected]);

  if (error) {
    return (
      <div
        role="alert"
        className="p-4 rounded-[var(--radius-card)] bg-[var(--danger-bg)] border border-[var(--danger)] text-[var(--danger-fg)] flex items-center gap-3"
      >
        <OctagonAlert className="w-5 h-5 shrink-0" aria-hidden="true" />
        <div className="text-sm font-medium">{error}</div>
      </div>
    );
  }

  const primaryCol = columns[0];
  const trailingCol = columns.length > 2 ? columns[columns.length - 1] : undefined;
  const detailCols = columns.slice(1, trailingCol ? -1 : undefined);

  const skeletonRowCount = resolveSkeletonRowCount(rows.length, 3, 5);
  const columnAlignments = selectable
    ? [undefined, ...columns.map((col) => col.align)]
    : columns.map((col) => col.align);
  const totalColCount = columns.length + (selectable ? 1 : 0);

  return (
    <div className="bg-[var(--bg-surface)] border border-[var(--border-hair)] rounded-[var(--radius-card)] shadow-[var(--shadow-subtle)] overflow-hidden">
      {/* Mobile stacked card-row view (< 768px): zero horizontal scrolling */}
      <div
        ref={mobileScrollRef}
        onScroll={isVirtualized ? handleMobileScroll : undefined}
        data-testid="datatable-mobile-list"
        data-virtualized={mobileWindow.virtualized ? 'true' : 'false'}
        style={mobileWindow.virtualized ? { maxHeight: `${maxViewportHeightPx}px` } : undefined}
        className={`md:hidden divide-y divide-[var(--border-hair)] overflow-x-hidden ${
          mobileWindow.virtualized ? 'overflow-y-auto' : ''
        }`}
      >
        {selectable && !loading && rows.length > 0 && onToggleSelectAll && (
          <div className="px-3 py-2 bg-[var(--bg-sunken)] flex items-center justify-between gap-2 sticky top-0 z-10">
            <label className="inline-flex items-center gap-2 text-xs font-semibold text-[var(--text-secondary)] cursor-pointer select-none">
              <input
                ref={mobileSelectAllRef}
                type="checkbox"
                data-testid="datatable-mobile-select-all"
                checked={allVisibleSelected}
                onChange={() => onToggleSelectAll(visibleRowKeys)}
                className="w-4 h-4 rounded accent-[var(--brand)] cursor-pointer"
              />
              <span>
                {allVisibleSelected
                  ? `All ${visibleRowKeys.length} selected`
                  : `Select all (${visibleRowKeys.length})`}
              </span>
            </label>
            {selectedVisibleCount > 0 && (
              <span className="text-[11px] font-mono-code font-semibold text-[var(--brand)]">
                {selectedVisibleCount} selected
              </span>
            )}
          </div>
        )}
        {loading ? (
          <div role="status" aria-busy="true" aria-label="Loading records…">
            <span className="sr-only">Loading records…</span>
            {Array.from({ length: Math.min(skeletonRowCount, 4) }).map((_, idx) => (
              <SkeletonListRow
                key={`mobile-skeleton-${idx}`}
                mode="mobile"
                rowIndex={idx}
                testId="datatable-mobile-skeleton-row"
              />
            ))}
          </div>
        ) : rows.length === 0 ? (
          <div className="p-4">
            <EmptyState title={emptyTitle} description={emptyDescription} />
          </div>
        ) : (
          <>
            {mobileWindow.topSpacerPx > 0 && (
              <div aria-hidden="true" style={{ height: `${mobileWindow.topSpacerPx}px` }} />
            )}
            {mobileSlice.map((row) => {
            const key = getRowKey(row);
            const isSelected = Boolean(selectable && selectedRowKeys!.has(key));
            return (
              <div
                key={key}
                role={onRowClick ? 'button' : undefined}
                tabIndex={onRowClick ? 0 : undefined}
                onClick={onRowClick ? () => onRowClick(row) : undefined}
                onKeyDown={
                  onRowClick
                    ? (e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          onRowClick(row);
                        }
                      }
                    : undefined
                }
                className={`p-3 flex flex-col gap-2 transition-colors ${
                  isSelected ? 'bg-[var(--brand-soft)]/50' : ''
                } ${
                  onRowClick
                    ? 'cursor-pointer hover:bg-[var(--bg-tint)] active:bg-[var(--bg-sunken)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus)]'
                    : ''
                }`}
              >
                {primaryCol && (
                  <div className="flex flex-wrap items-start justify-between gap-2 min-w-0">
                    <div className="flex items-start gap-2.5 min-w-0 flex-1">
                      {selectable && (
                        <input
                          type="checkbox"
                          data-testid={`datatable-mobile-select-${key}`}
                          aria-label={`${selectionAriaLabel} ${key}`}
                          checked={isSelected}
                          onClick={(e) => e.stopPropagation()}
                          onChange={() => onToggleRowSelection!(key)}
                          className="w-4 h-4 mt-0.5 rounded accent-[var(--brand)] cursor-pointer shrink-0"
                        />
                      )}
                      <div
                        className={`min-w-0 flex-1 text-xs font-semibold text-[var(--text-primary)] ${
                          primaryCol.mono
                            ? 'font-mono-code tabular-nums whitespace-nowrap truncate'
                            : '[overflow-wrap:anywhere]'
                        }`}
                      >
                        {primaryCol.render(row)}
                      </div>
                    </div>
                    {trailingCol && (
                      <div
                        className={`min-w-0 max-w-full text-right text-xs text-[var(--text-primary)] [overflow-wrap:anywhere] ${
                          trailingCol.mono ? 'font-mono-code tabular-nums' : ''
                        }`}
                      >
                        {trailingCol.render(row)}
                      </div>
                    )}
                  </div>
                )}

                {detailCols.length > 0 && (
                  <dl className="grid grid-cols-1 gap-1.5 pt-1.5 border-t border-[var(--border-hair)]">
                    {detailCols.map((col) => (
                      <div
                        key={col.key}
                        className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5 text-xs min-w-0"
                      >
                        <dt className="text-[10px] font-semibold uppercase tracking-[0.04em] text-[var(--text-muted)] shrink-0">
                          {col.header}
                        </dt>
                        <dd
                          className={`text-right text-[var(--text-primary)] min-w-0 max-w-full [overflow-wrap:anywhere] tabular-nums ${
                            col.mono ? 'font-mono-code text-[11px]' : ''
                          }`}
                        >
                          {col.render(row)}
                        </dd>
                      </div>
                    ))}
                  </dl>
                )}
              </div>
            );
          })}
            {mobileWindow.bottomSpacerPx > 0 && (
              <div aria-hidden="true" style={{ height: `${mobileWindow.bottomSpacerPx}px` }} />
            )}
          </>
        )}
      </div>

      {/* Tablet & Desktop semantic table (>= 768px) */}
      <div
        ref={desktopScrollRef}
        onScroll={isVirtualized ? handleDesktopScroll : undefined}
        data-virtualized={desktopWindow.virtualized ? 'true' : 'false'}
        style={desktopWindow.virtualized ? { maxHeight: `${maxViewportHeightPx}px` } : undefined}
        className={`hidden md:block overflow-x-auto ${
          desktopWindow.virtualized ? 'overflow-y-auto' : ''
        }`}
      >
        <table className="w-full border-collapse text-left">
          {caption && <caption className="sr-only">{caption}</caption>}
          <thead className={desktopWindow.virtualized ? 'sticky top-0 z-10' : undefined}>
            <tr className="bg-[var(--bg-tint)] border-b border-[var(--border-hair)]">
              {selectable && (
                <th scope="col" className="w-10 pl-4 pr-1 py-3 text-left">
                  {onToggleSelectAll ? (
                    <input
                      ref={desktopSelectAllRef}
                      type="checkbox"
                      data-testid="datatable-select-all"
                      aria-label={`Select all ${caption ?? 'rows'}`}
                      checked={allVisibleSelected}
                      disabled={loading || rows.length === 0}
                      onChange={() => onToggleSelectAll(visibleRowKeys)}
                      className="w-4 h-4 rounded accent-[var(--brand)] cursor-pointer align-middle disabled:opacity-40"
                    />
                  ) : (
                    <span className="sr-only">Select</span>
                  )}
                </th>
              )}
              {columns.map((col) => (
                <th
                  key={col.key}
                  scope="col"
                  className={`px-3.5 py-2.5 text-[11px] leading-4 font-semibold text-[var(--text-secondary)] whitespace-nowrap ${
                    col.align === 'right' ? 'text-right' : 'text-left'
                  }`}
                >
                  {col.header}
                </th>
              ))}
            </tr>
          </thead>
          <tbody className="divide-y divide-[var(--border-hair)]">
            {loading ? (
              Array.from({ length: skeletonRowCount }).map((_, idx) => (
                <SkeletonListRow
                  key={`skeleton-${idx}`}
                  mode="table"
                  columns={totalColCount}
                  rowIndex={idx}
                  columnAlignments={columnAlignments}
                  testId="datatable-skeleton-row"
                />
              ))
            ) : rows.length === 0 ? (
              <tr>
                <td colSpan={totalColCount} className="p-8">
                  <EmptyState title={emptyTitle} description={emptyDescription} />
                </td>
              </tr>
            ) : (
              <>
                {desktopWindow.topSpacerPx > 0 && (
                  <tr aria-hidden="true">
                    <td
                      colSpan={totalColCount}
                      className="p-0 border-0"
                      style={{ height: `${desktopWindow.topSpacerPx}px` }}
                    />
                  </tr>
                )}
                {desktopSlice.map((row) => {
                  const key = getRowKey(row);
                  const isSelected = Boolean(selectable && selectedRowKeys!.has(key));
                  return (
                    <tr
                      key={key}
                      onClick={onRowClick ? () => onRowClick(row) : undefined}
                      className={`transition-colors hover:bg-[var(--bg-tint)]/80 ${
                        isSelected ? 'bg-[var(--brand-soft)]/50' : ''
                      } ${onRowClick ? 'cursor-pointer' : ''}`}
                    >
                      {selectable && (
                        <td
                          className="w-10 pl-4 pr-1 py-3 align-middle"
                          onClick={(e) => e.stopPropagation()}
                        >
                          <input
                            type="checkbox"
                            data-testid={`datatable-select-${key}`}
                            aria-label={`${selectionAriaLabel} ${key}`}
                            checked={isSelected}
                            onChange={() => onToggleRowSelection!(key)}
                            className="w-4 h-4 rounded accent-[var(--brand)] cursor-pointer align-middle"
                          />
                        </td>
                      )}
                      {columns.map((col) => (
                        <td
                          key={col.key}
                          className={`px-3.5 py-2.5 text-[12.5px] leading-5 text-[var(--text-primary)] tabular-nums ${
                            col.align === 'right' ? 'text-right' : 'text-left'
                          } ${col.mono ? 'font-mono-code text-[11.5px] whitespace-nowrap' : ''}`}
                        >
                          {col.render(row)}
                        </td>
                      ))}
                    </tr>
                  );
                })}
                {desktopWindow.bottomSpacerPx > 0 && (
                  <tr aria-hidden="true">
                    <td
                      colSpan={totalColCount}
                      className="p-0 border-0"
                      style={{ height: `${desktopWindow.bottomSpacerPx}px` }}
                    />
                  </tr>
                )}
              </>
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}

/* ============================================================================
 * 7. Drawer (Right, 560px, Portaled to document.body, --shadow-overlay)
 * ============================================================================ */
export interface DrawerProps {
  open: boolean;
  onClose: () => void;
  title: string;
  subtitle?: string;
  children: React.ReactNode;
  footer?: React.ReactNode;
}

export const Drawer: React.FC<DrawerProps> = ({
  open,
  onClose,
  title,
  subtitle,
  children,
  footer,
}) => {
  useEffect(() => {
    if (!open) return;
    const handleKeyDown = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [open, onClose]);

  if (!open || typeof document === 'undefined') return null;

  return createPortal(
    <div
      className="fixed inset-0 z-50 flex justify-end bg-[var(--scrim)]"
      role="dialog"
      aria-modal="true"
      aria-labelledby="drawer-title"
    >
      <div className="fixed inset-0" onClick={onClose} aria-hidden="true" />
      <aside className="relative z-10 w-full max-w-[660px] h-full bg-[var(--bg-surface)] border-l border-[var(--border-hair)] shadow-[var(--shadow-overlay)] flex flex-col justify-between overflow-hidden animate-drawer-in">
        <header className="px-5 sm:px-6 py-4 bg-[var(--bg-surface)] border-b border-[var(--border-hair)] flex items-center justify-between gap-3 shrink-0">
          <div className="min-w-0">
            <h2
              id="drawer-title"
              className="text-[17px] font-bold text-[var(--text-primary)] tracking-tight truncate"
            >
              {title}
            </h2>
            {subtitle && (
              <p className="text-xs text-[var(--text-secondary)] mt-0.5 truncate">{subtitle}</p>
            )}
          </div>
          <Button
            variant="outline"
            size="sm"
            onClick={onClose}
            aria-label="Close drawer"
            icon={<X className="w-3.5 h-3.5" />}
          >
            Close
          </Button>
        </header>
        <div className="px-5 sm:px-6 py-5 overflow-y-auto flex-1">{children}</div>
        {footer && (
          <footer className="px-5 sm:px-6 py-3.5 bg-[var(--bg-sunken)]/70 border-t border-[var(--border-hair)] flex flex-wrap items-center justify-end gap-2 sm:gap-2.5 shrink-0">
            {footer}
          </footer>
        )}
      </aside>
    </div>,
    document.body
  );
};

/* ============================================================================
 * 8. Modal (Portaled to document.body, 16px radius, --shadow-overlay)
 * ============================================================================ */
export interface ModalProps {
  open: boolean;
  onClose: () => void;
  title: string;
  description?: string;
  children: React.ReactNode;
  footer?: React.ReactNode;
}

export const Modal: React.FC<ModalProps> = ({
  open,
  onClose,
  title,
  description,
  children,
  footer,
}) => {
  useEffect(() => {
    if (!open) return;
    const handleKeyDown = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [open, onClose]);

  if (!open || typeof document === 'undefined') return null;

  return createPortal(
    <div
      data-modal-overlay="true"
      className="fixed inset-0 z-50 flex items-center justify-center p-2.5 sm:p-4 bg-[var(--scrim)]"
      role="dialog"
      aria-modal="true"
      aria-labelledby="modal-title"
    >
      <div className="fixed inset-0" onClick={onClose} aria-hidden="true" />
      <div
        data-modal-dialog="true"
        className="relative z-10 w-full max-w-xl max-h-[92vh] flex flex-col bg-[var(--bg-surface)] border border-[var(--border-hair)] rounded-[var(--radius-hero)] shadow-[var(--shadow-overlay)] overflow-hidden"
      >
        <header className="px-5 py-4 sm:px-6 sm:py-4.5 bg-[var(--bg-surface)] border-b border-[var(--border-hair)] flex items-start justify-between gap-3 shrink-0">
          <div className="min-w-0">
            <h2
              id="modal-title"
              className="text-base sm:text-[17px] font-bold text-[var(--text-primary)] tracking-[-0.02em] truncate"
            >
              {title}
            </h2>
            {description && (
              <p className="text-xs sm:text-[13px] text-[var(--text-secondary)] mt-0.5 leading-relaxed">{description}</p>
            )}
          </div>
          <Button
            variant="outline"
            size="sm"
            onClick={onClose}
            aria-label="Close modal"
            icon={<X className="w-3.5 h-3.5" />}
          >
            Close
          </Button>
        </header>
        <div data-modal-body="true" className="p-5 sm:p-6 overflow-y-auto flex-1">{children}</div>
        {footer && (
          <footer className="px-5 py-3.5 sm:px-6 bg-[var(--bg-tint)]/60 border-t border-[var(--border-hair)] flex items-center justify-end gap-2.5 shrink-0">
            {footer}
          </footer>
        )}
      </div>
    </div>,
    document.body
  );
};

/* ============================================================================
 * 9. Toast (aria-live="polite", non-green semantic tones)
 * ============================================================================ */
export interface ToastProps {
  tone?: 'ok' | 'warn' | 'danger' | 'info';
  title: string;
  message?: string;
  onDismiss?: () => void;
}

export const Toast: React.FC<ToastProps> = ({
  tone = 'info',
  title,
  message,
  onDismiss,
}) => {
  const toneStyles: Record<'ok' | 'warn' | 'danger' | 'info', string> = {
    ok: 'bg-[var(--brand-soft)] text-[var(--brand-soft-fg)] border-[var(--navy-200)]',
    warn: 'bg-[var(--warning-bg)] text-[var(--warning)] border-[var(--warning)]/40',
    danger: 'bg-[var(--danger-bg)] text-[var(--danger-fg)] border-[var(--danger)]/40',
    info: 'bg-[var(--info-bg)] text-[var(--info)] border-[var(--info)]/40',
  };

  const toneIcons: Record<'ok' | 'warn' | 'danger' | 'info', React.ReactNode> = {
    ok: <CheckCircle2 className="w-5 h-5 shrink-0 mt-0.5" aria-hidden="true" />,
    warn: <AlertTriangle className="w-5 h-5 shrink-0 mt-0.5" aria-hidden="true" />,
    danger: <OctagonAlert className="w-5 h-5 shrink-0 mt-0.5" aria-hidden="true" />,
    info: <Info className="w-5 h-5 shrink-0 mt-0.5" aria-hidden="true" />,
  };

  return (
    <div
      role="status"
      aria-live="polite"
      className={`px-4 sm:px-5 py-3.5 rounded-[var(--radius-card)] border flex items-start justify-between gap-3 animate-utr-row-in ${toneStyles[tone]}`}
    >
      <div className="flex items-start gap-2.5 min-w-0">
        {toneIcons[tone]}
        <div className="flex flex-col gap-0.5 min-w-0">
          <span className="text-xs font-bold tracking-wide">{title}</span>
          {message && <p className="text-sm">{message}</p>}
        </div>
      </div>
      {onDismiss && (
        <Button variant="ghost" size="sm" onClick={onDismiss}>
          Dismiss
        </Button>
      )}
    </div>
  );
};

/* ============================================================================
 * 10. Tabs, Skeleton, EmptyState
 * ============================================================================ */
export interface TabItem {
  id: string;
  label: string;
  badge?: string | number;
}

export interface TabsProps {
  items: ReadonlyArray<TabItem>;
  activeId: string;
  onChange: (id: string) => void;
}

export const Tabs: React.FC<TabsProps> = ({ items, activeId, onChange }) => {
  const listRef = React.useRef<HTMLDivElement>(null);
  const [fadeRight, setFadeRight] = React.useState(false);
  const updateFade = React.useCallback((): void => {
    const el = listRef.current;
    if (el) setFadeRight(el.scrollWidth - el.clientWidth - el.scrollLeft > 4);
  }, []);
  React.useEffect(() => {
    const el = listRef.current;
    el?.querySelector<HTMLElement>('[aria-selected="true"]')?.scrollIntoView({
      inline: 'center',
      block: 'nearest',
    });
    updateFade();
  }, [activeId, updateFade]);

  return (
    <div className="relative min-w-0 max-w-full border-b border-[var(--border-hair)]">
      <div
        ref={listRef}
        role="tablist"
        onScroll={updateFade}
        className="flex items-center gap-1 sm:gap-2 overflow-x-auto no-scrollbar max-w-full"
      >
        {items.map((item) => {
          const active = item.id === activeId;
          return (
            <button
              key={item.id}
              role="tab"
              type="button"
              aria-selected={active}
              onClick={() => onChange(item.id)}
              className={`relative h-10 px-3 sm:px-3.5 text-[13px] whitespace-nowrap shrink-0 transition-colors cursor-pointer inline-flex items-center gap-1.5 border-b-2 -mb-px ${
                active
                  ? 'border-[var(--brand)] text-[var(--text-primary)] font-semibold'
                  : 'border-transparent text-[var(--text-muted)] font-medium hover:text-[var(--text-primary)]'
              }`}
            >
              <span className="whitespace-nowrap">{item.label}</span>
              {item.badge !== undefined && (
                <span
                  className={`text-[11.5px] font-medium tabular-nums whitespace-nowrap shrink-0 ${
                    active ? 'text-[var(--brand)] font-semibold' : 'text-[var(--text-muted)]'
                  }`}
                >
                  {item.badge}
                </span>
              )}
            </button>
          );
        })}
      </div>
      {fadeRight && (
        <span
          aria-hidden="true"
          className="pointer-events-none absolute inset-y-0 right-0 w-8 bg-gradient-to-l from-[var(--bg-app)] to-transparent sm:hidden"
        />
      )}
    </div>
  );
};

export interface EmptyStateProps {
  title: string;
  description: string;
  action?: React.ReactNode;
}

export const EmptyState: React.FC<EmptyStateProps> = ({
  title,
  description,
  action,
}) => {
  return (
    <div className="p-8 rounded-[var(--radius-card)] bg-[var(--bg-tint)]/60 border border-[var(--border-hair)] flex flex-col items-center text-center gap-2.5">
      <span className="w-12 h-12 rounded-[var(--radius-panel)] bg-[var(--brand-soft)] text-[var(--brand)] border border-[var(--navy-200)] inline-flex items-center justify-center">
        <Inbox className="w-5 h-5" aria-hidden="true" />
      </span>
      <h4 className="text-[15px] font-bold text-[var(--text-primary)]">{title}</h4>
      <p className="text-xs sm:text-sm text-[var(--text-secondary)] max-w-md leading-relaxed">{description}</p>
      {action && <div className="mt-2">{action}</div>}
    </div>
  );
};

/* ============================================================================
 * 11. Keypad (Pit Auctioneer Numeric Keypad — >= 64px touch targets)
 * ============================================================================ */
export interface KeypadProps {
  value: string;
  onChange: (nextVal: string) => void;
  onQuickIncrement?: (deltaRupees: number) => void;
  label?: string;
}

export const Keypad: React.FC<KeypadProps> = ({
  value,
  onChange,
  onQuickIncrement,
  label = 'Bid Price (₹ / kg)',
}) => {
  const keys = ['1', '2', '3', '4', '5', '6', '7', '8', '9', 'C', '0', 'BACK'] as const;

  const handleKey = (k: (typeof keys)[number]): void => {
    if (k === 'C') {
      onChange('0');
      return;
    }
    if (k === 'BACK') {
      onChange(value.length > 1 ? value.slice(0, -1) : '0');
      return;
    }
    const next = value === '0' ? k : `${value}${k}`;
    onChange(next);
  };

  return (
    <div className="flex flex-col gap-2">
      <div className="px-3 py-2 rounded-[var(--radius-panel)] bg-[var(--bg-surface)] border border-[var(--brand)]/40 flex items-baseline justify-between gap-2">
        <span className="text-[11px] font-semibold text-[var(--text-secondary)]">
          {label}
        </span>
        <span className="text-lg sm:text-xl font-bold tabular-nums tracking-[-0.02em] text-[var(--brand)]">
          ₹{Number(value || '0').toLocaleString('en-IN')}/kg
        </span>
      </div>

      {onQuickIncrement && (
        <div className="grid grid-cols-4 gap-1.5">
          {[5, 10, 25, 50].map((inc) => (
            <Button
              key={inc}
              variant="secondary"
              size="sm"
              onClick={() => onQuickIncrement(inc)}
              className="w-full font-semibold tabular-nums"
            >
              +₹{inc}
            </Button>
          ))}
        </div>
      )}

      <div className="p-1.5 rounded-[var(--radius-panel)] bg-[var(--bg-sunken)]/75 grid grid-cols-3 gap-1.5">
        {keys.map((k) => (
          <button
            key={k}
            type="button"
            aria-label={k === 'BACK' ? 'Backspace' : k === 'C' ? 'Clear' : undefined}
            onClick={() => handleKey(k)}
            className="min-h-[36px] sm:min-h-[38px] rounded-[var(--radius-control)] bg-[var(--bg-surface)] border border-[var(--border-hair)] hover:border-[var(--navy-300)] hover:bg-[var(--tint-hover)] shadow-[var(--shadow-btn)] active:translate-y-[0.5px] text-[14px] font-semibold tabular-nums text-[var(--text-primary)] flex items-center justify-center cursor-pointer transition-all"
          >
            {k === 'BACK' ? <Delete className="w-4 h-4" aria-hidden="true" /> : k}
          </button>
        ))}
      </div>
    </div>
  );
};

/* ============================================================================
 * 12. SpeciesTile (Crisp Pure-White Interactive Tile for Recessed Selection Trays)
 * ============================================================================ */
export interface SpeciesTileProps {
  code: string;
  nameEn: string;
  nameMl: string;
  floorPriceFormatted: string;
  selected: boolean;
  onSelect: () => void;
}

export const SpeciesTile: React.FC<SpeciesTileProps> = ({
  code,
  nameEn,
  nameMl,
  floorPriceFormatted,
  selected,
  onSelect,
}) => {
  const manglishName = extractManglishName(nameMl, code);
  return (
    <button
      type="button"
      onClick={onSelect}
      className={`min-h-[54px] px-3 py-2 rounded-[var(--radius-control)] border text-left transition-all cursor-pointer flex flex-col justify-between gap-1 active:translate-y-[0.5px] ${
        selected
          ? 'bg-[var(--brand-soft)] border-[var(--brand)] ring-1 ring-[var(--brand)] shadow-[var(--shadow-subtle)]'
          : 'bg-[var(--bg-surface)] border-[var(--border-hair)] shadow-[var(--shadow-btn)] hover:border-[var(--navy-300)] hover:bg-[var(--bg-surface)]'
      }`}
    >
      <div className="flex items-center justify-between gap-1.5 w-full">
        <span className="inline-flex items-center gap-1.5 text-[11px] font-medium text-[var(--text-muted)] truncate">
          <SpeciesGlyph code={`${code} ${nameEn}`} size={13} className="shrink-0" />
          <span className="truncate">{manglishName}</span>
        </span>
        <span
          className={`text-[11.5px] font-semibold tabular-nums shrink-0 ${
            selected ? 'text-[var(--brand)]' : 'text-[var(--decor-aqua)]'
          }`}
        >
          {floorPriceFormatted}/kg
        </span>
      </div>
      <div className="flex items-center justify-between gap-2">
        <span className="text-[13px] font-semibold text-[var(--text-primary)] leading-snug tracking-[-0.01em] truncate">
          {nameEn}
        </span>
        <span
          aria-hidden="true"
          className={`w-4 h-4 rounded-full border shrink-0 inline-flex items-center justify-center transition-colors ${
            selected
              ? 'border-[var(--brand)] bg-[var(--brand)]'
              : 'border-[var(--control-border)] bg-[var(--bg-surface)]'
          }`}
        >
          {selected && <span className="w-1.5 h-1.5 rounded-full bg-white" />}
        </span>
      </div>
    </button>
  );
};

/* ============================================================================
 * 13. ConnectivityBadge (Online / Offline + Queue Count)
 * ============================================================================ */
export interface ConnectivityBadgeProps {
  online: boolean;
  queuedCount: number;
  onToggleSimulateOffline?: (() => void) | undefined;
}

export const ConnectivityBadge: React.FC<ConnectivityBadgeProps> = ({
  online,
  queuedCount,
  onToggleSimulateOffline,
}) => {
  const pillClasses = `inline-flex items-center gap-1.5 h-7.5 px-2.5 rounded-[var(--radius-control)] border text-[11.5px] font-semibold transition-colors ${
    online
      ? 'bg-[var(--decor-aqua-soft)] text-[var(--decor-aqua)] border-[var(--status-ok-border)]'
      : 'bg-[var(--warning-bg)] text-[var(--warning)] border-[var(--warning)]/40'
  }`;

  const content = (
    <>
      {online ? <Wifi className="w-3.5 h-3.5" /> : <WifiOff className="w-3.5 h-3.5" />}
      <span>{online ? 'Online' : 'Offline Queue'}</span>
      {queuedCount > 0 && (
        <span className="px-1.5 py-0.5 rounded-[var(--radius-chip)] bg-[var(--brand)] text-[var(--brand-fg)] tabular-nums text-[11px] leading-none">
          {queuedCount}
        </span>
      )}
    </>
  );

  return (
    <div className="inline-flex items-center gap-2" aria-live="polite">
      {onToggleSimulateOffline ? (
        <button
          type="button"
          onClick={onToggleSimulateOffline}
          title="Click to toggle offline queue simulation"
          className={`${pillClasses} cursor-pointer`}
        >
          {content}
        </button>
      ) : (
        <span role="status" className={pillClasses}>
          {content}
        </span>
      )}
    </div>
  );
};

/* ============================================================================
 * 14. AppShell (Swiggy Partner Crisp White Sidebar + Elevated Top Header)
 *     & DocksideShell (Mobile/Tablet Dockside Layout with >=64px touch targets)
 * ============================================================================ */
export interface NavItem {
  id: string;
  labelEn: string;
  labelMl: string;
  shortLabelEn?: string | undefined;
  shortLabelMl?: string | undefined;
  icon: React.ReactNode;
  badge?: string | undefined;
  group?: 'operations' | 'clearing' | 'governance' | undefined;
}

export interface SidebarBadgeProps {
  label: string;
  active?: boolean | undefined;
}

export const SidebarBadge: React.FC<SidebarBadgeProps> = ({
  label,
  active = false,
}) => {
  return (
    <span
      data-testid="sidebar-workspace-badge"
      className={`text-[11.5px] tabular-nums leading-none shrink-0 transition-colors ${
        active
          ? 'text-[var(--brand)] font-semibold'
          : 'text-[var(--sidebar-text-muted)] font-medium'
      }`}
    >
      {label}
    </span>
  );
};

export interface OperatorCardSummary {
  initials: string;
  fullName: string;
  roleBadge: string;
  phoneE164: string;
  onOpenProfile: () => void;
}

export interface ShellLayoutProps {
  brandSubtitle: string;
  navItems: ReadonlyArray<NavItem>;
  activeNavId: string;
  onSelectNav: (id: string) => void;
  lang: 'en' | 'ml';
  headerLeft?: React.ReactNode | undefined;
  headerRight: React.ReactNode;
  sidebarHeaderExtra?: React.ReactNode;
  operatorCard?: OperatorCardSummary | undefined;
  /** Shows a subtle slim indeterminate progress bar along the top edge during background data sync */
  refreshing?: boolean | undefined;
  /** Accessible status label announced while synchronizing */
  refreshingLabel?: string | undefined;
  /** Optional contextual strip rendered at the top of the workspace area (e.g., network/export toasts) */
  workspaceTopBar?: React.ReactNode | undefined;
  children: React.ReactNode;
}

export const AppShell: React.FC<ShellLayoutProps> = ({
  brandSubtitle,
  navItems,
  activeNavId,
  onSelectNav,
  headerLeft,
  headerRight,
  sidebarHeaderExtra,
  operatorCard,
  refreshing = false,
  refreshingLabel,
  workspaceTopBar,
  children,
}) => {
  const [sidebarCollapsed, setSidebarCollapsed] = useState<boolean>(() => {
    if (typeof window !== 'undefined') {
      return window.innerWidth >= 768 && window.innerWidth < 1100;
    }
    return false;
  });
  const [mobileNavOpen, setMobileNavOpen] = useState(false);

  const navGroups: ReadonlyArray<{
    id: 'operations' | 'clearing' | 'governance';
    title: string;
  }> = [
    { id: 'operations', title: 'Dockside & Pit' },
    { id: 'clearing', title: 'Clearing & Passbooks' },
    { id: 'governance', title: 'Governance & Platform' },
  ];

  const activeItem = navItems.find((n) => n.id === activeNavId);
  const showBottomNav = navItems.length > 1;

  return (
    <div className="min-h-screen flex flex-col md:flex-row bg-[var(--bg-app)] text-[var(--text-primary)] overflow-x-clip">
      <TopProgressBar
        active={refreshing}
        label={refreshingLabel}
        placement="fixed"
      />
      <SpeciesGlyphSprite />
      {/* Mobile Slide-Over Navigation Drawer (< 768px) */}
      {mobileNavOpen && (
        <div
          className="fixed inset-0 z-50 md:hidden flex bg-[var(--scrim)]"
          role="dialog"
          aria-modal="true"
          aria-label="Mobile Navigation Menu"
        >
          <div
            className="fixed inset-0"
            onClick={() => setMobileNavOpen(false)}
            aria-hidden="true"
          />
          <aside className="relative z-10 w-[276px] max-w-[85vw] h-full bg-[var(--sidebar-bg)] text-[var(--sidebar-text)] border-r border-[var(--sidebar-border)] p-3.5 flex flex-col justify-between overflow-y-auto">
            <div className="flex flex-col gap-4">
              <div className="flex items-center justify-between gap-2 px-1">
                <div className="flex items-center gap-2.5 min-w-0">
                  <MaritimeCrestSvgEmblem size={32} />
                  <div className="min-w-0">
                    <div className="text-sm font-bold text-[var(--sidebar-text)] tracking-tight truncate">
                      HarbourOS
                    </div>
                    <div className="text-[11px] font-medium text-[var(--sidebar-text-muted)] truncate">
                      {brandSubtitle}
                    </div>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => setMobileNavOpen(false)}
                  aria-label="Close mobile menu"
                  className="w-8 h-8 rounded-[var(--radius-control)] bg-[var(--sidebar-surface)] border border-[var(--border-hair)] inline-flex items-center justify-center text-[var(--sidebar-text-muted)] hover:text-[var(--sidebar-text)] hover:border-[var(--brand)] cursor-pointer transition-colors"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>

              {sidebarHeaderExtra && (
                <div className="w-full">{sidebarHeaderExtra}</div>
              )}

              <nav className="flex flex-col gap-3" aria-label="Mobile Grouped Navigation">
                {navGroups.map((grp) => {
                  const groupItems = navItems.filter(
                    (item) => (item.group ?? 'operations') === grp.id
                  );
                  if (groupItems.length === 0) return null;
                  return (
                    <div
                      key={grp.id}
                      className="flex flex-col gap-0.5 pt-3 border-t border-[var(--sidebar-border)]/70 first:pt-0 first:border-t-0"
                    >
                      <div className="px-3 pb-1 text-[11px] font-semibold tracking-[0.03em] text-[var(--sidebar-text-muted)]">
                        {grp.title}
                      </div>
                      {groupItems.map((item) => {
                        const active = item.id === activeNavId;
                        const labelText = item.labelEn;
                        return (
                          <button
                            key={item.id}
                            type="button"
                            onClick={() => {
                              onSelectNav(item.id);
                              setMobileNavOpen(false);
                            }}
                            className={`h-10 w-full px-3 rounded-[var(--radius-control)] flex items-center justify-between gap-2 text-left text-[13px] transition-colors cursor-pointer ${
                              active
                                ? 'bg-[var(--sidebar-active)] text-[var(--brand)] font-bold'
                                : 'text-[var(--sidebar-text-muted)] font-semibold hover:bg-[var(--sidebar-hover)] hover:text-[var(--sidebar-text)]'
                            }`}
                          >
                            <span className="flex items-center gap-2.5 min-w-0">
                              <span className={`shrink-0 ${active ? 'text-[var(--brand)]' : 'opacity-75'}`}>
                                {item.icon}
                              </span>
                              <span className="truncate">{labelText}</span>
                            </span>
                            {item.badge && (
                              <SidebarBadge label={item.badge} active={active} />
                            )}
                          </button>
                        );
                      })}
                    </div>
                  );
                })}
              </nav>
            </div>

            {operatorCard && (
              <div className="pt-3 border-t border-[var(--sidebar-border)]">
                <button
                  type="button"
                  onClick={() => {
                    setMobileNavOpen(false);
                    operatorCard.onOpenProfile();
                  }}
                  className="p-2 w-full rounded-[var(--radius-control)] hover:bg-[var(--sidebar-hover)] flex items-center gap-2.5 text-left transition-colors cursor-pointer"
                >
                  <span className="w-8 h-8 rounded-full bg-[var(--brand)] text-white text-[11px] font-semibold inline-flex items-center justify-center shrink-0">
                    {operatorCard.initials}
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="text-[12.5px] font-semibold text-[var(--sidebar-text)] truncate">
                      {operatorCard.fullName}
                    </div>
                    <div className="text-[11px] text-[var(--sidebar-text-muted)] truncate">
                      {operatorCard.roleBadge} · Profile
                    </div>
                  </div>
                </button>
              </div>
            )}
          </aside>
        </div>
      )}

      {/* Crisp Pure-White Sidebar on Tablet (md: 768px+) & Desktop */}
      <aside
        aria-label="Primary Sidebar"
        className={`hidden md:flex shrink-0 bg-[var(--sidebar-bg)] text-[var(--sidebar-text)] border-r border-[var(--sidebar-border)] flex-col justify-between sticky top-0 self-start h-screen h-dvh transition-[width,padding] duration-200 no-print ${
          sidebarCollapsed ? 'w-[68px] p-2 items-center' : 'w-[236px] xl:w-[244px] p-3.5'
        }`}
      >
        <div className="flex flex-col gap-3.5 w-full min-h-0 flex-1 overflow-y-auto">
          <div
            className={`pt-0.5 flex items-center ${
              sidebarCollapsed ? 'flex-col gap-2 justify-center' : 'px-1 justify-between gap-2'
            }`}
          >
            <div className="flex items-center gap-2 min-w-0">
              <MaritimeCrestSvgEmblem size={30} />
              {!sidebarCollapsed && (
                <div className="min-w-0">
                  <div className="text-[14.5px] font-bold tracking-[-0.025em] text-[var(--sidebar-text)] truncate">
                    HarbourOS
                  </div>
                  <div className="text-[11px] font-medium text-[var(--sidebar-text-muted)] truncate">
                    {brandSubtitle}
                  </div>
                </div>
              )}
            </div>

            <button
              type="button"
              onClick={() => setSidebarCollapsed((prev) => !prev)}
              aria-label={sidebarCollapsed ? 'Expand sidebar' : 'Collapse sidebar'}
              title={sidebarCollapsed ? 'Expand sidebar' : 'Collapse sidebar'}
              className="w-7 h-7 shrink-0 rounded-[var(--radius-control)] bg-transparent text-[var(--sidebar-text-muted)] hover:bg-[var(--sidebar-hover)] hover:text-[var(--sidebar-text)] inline-flex items-center justify-center transition-colors cursor-pointer"
            >
              {sidebarCollapsed ? (
                <PanelLeftOpen className="w-3.5 h-3.5" />
              ) : (
                <PanelLeftClose className="w-3.5 h-3.5" />
              )}
            </button>
          </div>

          {!sidebarCollapsed && sidebarHeaderExtra && (
            <div className="w-full">{sidebarHeaderExtra}</div>
          )}

          <nav className="flex flex-col gap-3.5 w-full" aria-label="Workspace Navigation">
            {navGroups.map((grp) => {
              const groupItems = navItems.filter(
                (item) => (item.group ?? 'operations') === grp.id
              );
              if (groupItems.length === 0) return null;
              return (
                <div
                  key={grp.id}
                  className="flex flex-col gap-0.5 pt-3 border-t border-[var(--sidebar-border)] first:pt-0 first:border-t-0"
                >
                  {!sidebarCollapsed && (
                    <div className="px-2.5 pb-1 text-[11px] font-medium text-[var(--text-muted)]">
                      {grp.title}
                    </div>
                  )}
                  {groupItems.map((item) => {
                    const active = item.id === activeNavId;
                    const labelText = item.labelEn;
                    return (
                      <button
                        key={item.id}
                        type="button"
                        onClick={() => onSelectNav(item.id)}
                        title={labelText}
                        aria-label={labelText}
                        className={`relative h-9 rounded-[var(--radius-control)] flex items-center transition-colors cursor-pointer ${
                          sidebarCollapsed
                            ? 'w-9 mx-auto justify-center px-0'
                            : 'w-full px-2.5 justify-between gap-2 text-left'
                        } text-[13px] ${
                          active
                            ? 'bg-[var(--sidebar-active)] text-[var(--brand)] font-semibold'
                            : 'text-[var(--sidebar-text-muted)] font-medium hover:bg-[var(--sidebar-hover)] hover:text-[var(--sidebar-text)]'
                        }`}
                      >
                        <span
                          className={`flex items-center min-w-0 ${
                            sidebarCollapsed ? 'justify-center' : 'gap-2.5'
                          }`}
                        >
                          <span className={`shrink-0 ${active ? 'text-[var(--brand)]' : 'opacity-70'}`}>
                            {item.icon}
                          </span>
                          {!sidebarCollapsed && (
                            <span className="truncate">{labelText}</span>
                          )}
                        </span>
                        {!sidebarCollapsed && item.badge && (
                          <SidebarBadge label={item.badge} active={active} />
                        )}
                      </button>
                    );
                  })}
                </div>
              );
            })}
          </nav>
        </div>

        {/* Frameless Bottom Operator Profile Row */}
        <div className="flex flex-col w-full pt-2.5 border-t border-[var(--sidebar-border)]">
          {operatorCard && (
            <button
              type="button"
              onClick={operatorCard.onOpenProfile}
              title={`Operator Profile: ${operatorCard.fullName} (${operatorCard.roleBadge})`}
              aria-label={`Open Operator Profile for ${operatorCard.fullName}`}
              className={`rounded-[var(--radius-control)] hover:bg-[var(--sidebar-hover)] transition-colors cursor-pointer text-left ${
                sidebarCollapsed
                  ? 'w-9 h-9 mx-auto flex items-center justify-center p-0'
                  : 'px-2 py-2 w-full flex items-center gap-2.5'
              }`}
            >
              <span className="w-8 h-8 rounded-full bg-[var(--brand)] text-white text-[11px] font-semibold inline-flex items-center justify-center shrink-0">
                {operatorCard.initials}
              </span>
              {!sidebarCollapsed && (
                <div className="min-w-0 flex-1">
                  <div className="text-[12.5px] font-semibold text-[var(--sidebar-text)] truncate">
                    {operatorCard.fullName}
                  </div>
                  <div className="text-[11px] font-medium text-[var(--sidebar-text-muted)] truncate">
                    {operatorCard.roleBadge}
                  </div>
                </div>
              )}
            </button>
          )}
        </div>
      </aside>

      {/* Main Workspace Viewport */}
      <div className="flex-1 flex flex-col min-w-0">
        <header className="sticky top-0 z-30 h-14 px-4 sm:px-7 bg-white/95 backdrop-blur-md border-b border-[var(--border-hair)] flex items-center justify-between gap-2 sm:gap-4 no-print">
          <div className="flex items-center gap-2.5 min-w-0 flex-1">
            <span className="md:hidden shrink-0" aria-hidden="true">
              <MaritimeCrestSvgEmblem size={28} />
            </span>
            {headerLeft ? (
              <div className="min-w-0 flex-1">{headerLeft}</div>
            ) : (
              <span className="text-[14px] font-semibold text-[var(--text-primary)] truncate">
                {activeItem?.labelEn ?? 'Workspace'}
              </span>
            )}
          </div>
          <div className="flex items-center gap-1 shrink-0">
            {headerRight}
          </div>
        </header>

        {/* Mobile Bottom Tab Bar (< 768px) */}
        {showBottomNav && (
          <nav
            aria-label="Mobile Workspace Navigation"
            data-testid="mobile-bottom-nav"
            className="md:hidden fixed bottom-0 inset-x-0 z-40 bg-white border-t border-[var(--border-hair)] shadow-[var(--shadow-overlay)] pb-[env(safe-area-inset-bottom)] no-print"
          >
            <ul className="flex items-stretch justify-around px-1.5 pt-1.5 pb-1.5 gap-1">
              {(navItems.length > 5 ? navItems.slice(0, 4) : navItems).map((item) => {
                const active = item.id === activeNavId;
                const labelText = item.labelEn;
                const shortText = item.shortLabelEn ?? item.labelEn;
                return (
                  <li key={item.id} className="flex-1 min-w-0">
                    <button
                      type="button"
                      onClick={() => onSelectNav(item.id)}
                      aria-current={active ? 'page' : undefined}
                      aria-label={labelText}
                      className="w-full min-h-[50px] flex flex-col items-center justify-center gap-1 cursor-pointer active:scale-[0.97] transition-transform"
                    >
                      <span
                        className={`h-7 w-11 rounded-[var(--radius-control)] inline-flex items-center justify-center transition-colors ${
                          active
                            ? 'bg-[var(--brand-soft)] text-[var(--brand)]'
                            : 'text-[var(--text-secondary)]'
                        }`}
                      >
                        {item.icon}
                      </span>
                      <span
                        className={`max-w-full truncate px-0.5 text-[10.5px] leading-none ${
                          active
                            ? 'font-semibold text-[var(--brand)]'
                            : 'font-medium text-[var(--text-secondary)]'
                        }`}
                      >
                        {shortText}
                      </span>
                    </button>
                  </li>
                );
              })}
              {navItems.length > 5 && (
                <li className="flex-1 min-w-0">
                  <button
                    type="button"
                    onClick={() => setMobileNavOpen(true)}
                    aria-label="More workspaces"
                    className="w-full min-h-[50px] flex flex-col items-center justify-center gap-1 cursor-pointer active:scale-[0.97] transition-transform"
                  >
                    <span className="h-7 w-11 rounded-[var(--radius-control)] inline-flex items-center justify-center text-[var(--text-secondary)]">
                      <Menu className="w-4 h-4" />
                    </span>
                    <span className="text-[10.5px] leading-none font-medium text-[var(--text-secondary)]">
                      More
                    </span>
                  </button>
                </li>
              )}
            </ul>
          </nav>
        )}

        {/* Main Workspace Canvas */}
        <main
          className={`flex-1 w-full max-w-[1380px] mx-auto px-4 sm:px-7 lg:px-8 pt-5 ${
            showBottomNav ? 'pb-[calc(84px+env(safe-area-inset-bottom))]' : 'pb-10'
          } md:pb-10 sm:pt-6 flex flex-col gap-5`}
        >
          {workspaceTopBar}
          {children}
        </main>
      </div>
    </div>
  );
};

export const DocksideShell: React.FC<ShellLayoutProps> = ({
  brandSubtitle,
  navItems,
  activeNavId,
  onSelectNav,
  lang,
  headerRight,
  refreshing = false,
  refreshingLabel,
  workspaceTopBar,
  children,
}) => {
  return (
    <div className="min-h-screen flex flex-col bg-[var(--bg-app)] text-[var(--text-primary)] pb-24 overflow-x-clip">
      <TopProgressBar
        active={refreshing}
        label={refreshingLabel}
        placement="fixed"
      />
      <SpeciesGlyphSprite />
      <header className="sticky top-0 z-30 px-3 sm:px-6 lg:px-8 py-3 bg-white/95 backdrop-blur-md border-b border-[var(--border-hair)] shadow-[var(--shadow-topbar)] flex flex-wrap items-center justify-between gap-3 no-print">
        <div className="flex items-center gap-2.5">
          <MaritimeCrestSvgEmblem size={36} />
          <div>
            <span className="text-base font-extrabold tracking-[-0.02em] text-[var(--text-primary)]">HarbourOS</span>
            <span className="text-xs font-medium text-[var(--text-muted)] ml-2">{brandSubtitle}</span>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">{headerRight}</div>
      </header>

      <main className="flex-1 w-full max-w-[1200px] mx-auto px-3 sm:px-6 lg:px-8 py-5 sm:py-6 flex flex-col gap-6">
        {workspaceTopBar}
        {children}
      </main>

      <nav
        aria-label="Dockside Workspace Switcher"
        className="fixed bottom-0 inset-x-0 z-40 bg-white border-t border-[var(--border-hair)] shadow-[var(--shadow-overlay)] px-2 sm:px-4 py-2 flex items-center justify-around gap-1.5 sm:gap-2 no-print"
      >
        {navItems.slice(0, 4).map((item) => {
          const active = item.id === activeNavId;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => onSelectNav(item.id)}
              className={`min-h-[60px] flex-1 max-w-[260px] px-2.5 sm:px-4 rounded-[var(--radius-control)] flex items-center justify-center gap-1.5 sm:gap-2.5 text-xs sm:text-sm font-bold whitespace-nowrap transition-all cursor-pointer ${
                active
                  ? 'bg-gradient-to-r from-[var(--accent-bright)] to-[var(--brand)] text-white shadow-[var(--shadow-cta)]'
                  : 'bg-[var(--brand-soft)] text-[var(--brand-soft-fg)] hover:bg-[var(--navy-100)]'
              }`}
            >
              <span className="shrink-0">{item.icon}</span>
              <span className="truncate">
                {item.labelEn}
              </span>
            </button>
          );
        })}
      </nav>
    </div>
  );
};
