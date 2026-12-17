import React from 'react';
import {
  getSkeletonCellWidthClass,
  getSkeletonTextLineWidths,
  resolveSkeletonCardGridColumnsClass,
  resolveSkeletonListLayout,
  resolveSkeletonRowColumnKind,
  resolveWorkspaceSkeletonPreset,
  type SkeletonCardGridColumns,
  type SkeletonCardGridVariant,
  type SkeletonListVariant,
  type WorkspaceSkeletonKind,
} from './skeleton-layout.ts';

export type SkeletonVariant = 'rect' | 'text' | 'circle' | 'pill';
export type SkeletonTone = 'default' | 'contrast';

export interface SkeletonProps {
  variant?: SkeletonVariant;
  tone?: SkeletonTone;
  width?: string | number;
  height?: string | number;
  lines?: number;
  animated?: boolean;
  className?: string;
  testId?: string;
}

const VARIANT_CLASSES: Record<SkeletonVariant, string> = {
  rect: 'rounded-[var(--radius-control)]',
  text: 'h-3.5 rounded-[6px]',
  circle: 'rounded-full',
  pill: 'rounded-[var(--radius-pill)]',
};

const CARD_SURFACE = 'rounded-[var(--radius-card)] bg-[var(--bg-surface)] border border-[var(--border-hair)]';

export const Skeleton: React.FC<SkeletonProps> = ({
  variant = 'rect',
  tone = 'default',
  width,
  height,
  lines = 1,
  animated = true,
  className = '',
  testId,
}) => {
  const baseMotion = animated
    ? tone === 'contrast'
      ? 'skeleton-shimmer skeleton-tone-contrast'
      : 'skeleton-shimmer'
    : tone === 'contrast'
      ? 'bg-[var(--navy-200)]/65'
      : 'bg-[var(--bg-sunken)]';
  const style: React.CSSProperties | undefined =
    width !== undefined || height !== undefined
      ? { ...(width !== undefined ? { width } : {}), ...(height !== undefined ? { height } : {}) }
      : undefined;

  if (variant === 'text' && lines > 1) {
    return (
      <div
        aria-hidden="true"
        data-testid={testId}
        className={`flex flex-col gap-2 ${className}`}
        style={width !== undefined ? { width } : undefined}
      >
        {getSkeletonTextLineWidths(lines).map((wClass, idx) => (
          <div
            key={idx}
            style={height !== undefined ? { height } : undefined}
            className={`${baseMotion} ${VARIANT_CLASSES.text} ${wClass}`}
          />
        ))}
      </div>
    );
  }

  const defaultDims =
    className.trim() === '' && width === undefined && height === undefined
      ? variant === 'circle'
        ? 'h-9 w-9'
        : variant === 'pill'
          ? 'h-6 w-20'
          : variant === 'text'
            ? 'h-3.5 w-full'
            : 'h-4 w-full'
      : '';

  return (
    <div
      aria-hidden="true"
      data-testid={testId}
      style={style}
      className={`${baseMotion} ${VARIANT_CLASSES[variant]} ${defaultDims} ${className}`}
    />
  );
};

export const SkeletonMetric: React.FC<{ featured?: boolean; className?: string }> = ({
  featured = false,
  className = '',
}) => (
  <div
    aria-hidden="true"
    className={`rounded-[var(--radius-card)] p-4 flex flex-col justify-between gap-2 border min-w-0 ${
      featured ? 'bg-[var(--brand-soft)]/50 border-[var(--navy-200)]' : 'bg-[var(--bg-surface)] border-[var(--border-hair)]'
    } ${className}`}
  >
    <div className="flex items-center justify-between gap-2">
      <Skeleton variant="text" className="h-3.5 w-24" />
      <Skeleton variant="pill" className="h-5 w-16" />
    </div>
    <Skeleton className="h-7 w-32" />
    <Skeleton variant="text" className="h-3 w-28" />
  </div>
);

export const SkeletonCard: React.FC<{
  showHeader?: boolean;
  showAction?: boolean;
  children?: React.ReactNode;
  lines?: number;
  label?: string;
  testId?: string;
  className?: string;
}> = ({ showHeader = true, showAction = false, children, lines = 3, label, testId, className = '' }) => (
  <section
    role={label ? 'status' : undefined}
    aria-busy={label ? 'true' : undefined}
    aria-label={label}
    aria-hidden={label ? undefined : 'true'}
    data-testid={testId}
    className={`${CARD_SURFACE} overflow-hidden ${className}`}
  >
    {label && <span className="sr-only">{label}</span>}
    {showHeader && (
      <header className="px-4 py-3 border-b border-[var(--border-hair)] flex items-center justify-between gap-3">
        <div className="flex flex-col gap-1.5 min-w-0 flex-1">
          <Skeleton className="h-4 w-44 max-w-full" />
          <Skeleton variant="text" className="h-3 w-64 max-w-full" />
        </div>
        {showAction && <Skeleton variant="pill" className="h-8 w-24 shrink-0" />}
      </header>
    )}
    <div className="p-4">{children ?? <Skeleton variant="text" lines={lines} />}</div>
  </section>
);

export interface SkeletonListProps {
  items?: number;
  variant?: SkeletonListVariant;
  showAvatar?: boolean;
  showBadge?: boolean;
  surface?: 'card' | 'sunken' | 'plain';
  label?: string;
  testId?: string;
  className?: string;
}

export const SkeletonList: React.FC<SkeletonListProps> = ({
  items = 4,
  variant = 'activity',
  showAvatar,
  showBadge,
  surface = 'card',
  label,
  testId,
  className = '',
}) => {
  const spec = resolveSkeletonListLayout(variant);
  const safeItems = Math.max(1, Math.min(12, Math.floor(items)));
  const renderAvatar = showAvatar ?? spec.defaultAvatar;
  const renderBadge = showBadge ?? spec.defaultBadge;
  const itemSurfaceClass =
    surface === 'sunken'
      ? 'p-3 rounded-[var(--radius-control)] bg-[var(--bg-sunken)] border border-[var(--border-hair)]'
      : surface === 'plain'
        ? 'py-2.5 border-b border-[var(--border-hair)] last:border-b-0'
        : `p-3 ${CARD_SURFACE}`;
  const innerTone: SkeletonTone = surface === 'sunken' ? 'contrast' : 'default';

  return (
    <div
      role={label ? 'status' : undefined}
      aria-busy={label ? 'true' : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : 'true'}
      data-testid={testId}
      className={`flex flex-col ${surface === 'plain' ? '' : 'gap-2'} ${className}`}
    >
      {label && <span className="sr-only">{label}</span>}
      {Array.from({ length: safeItems }).map((_, idx) => {
        const titleWidth = spec.titleWidthCycle[idx % spec.titleWidthCycle.length] ?? 'w-40';
        if (variant === 'key-value') {
          return (
            <div key={idx} className={`${itemSurfaceClass} flex items-center justify-between gap-3`}>
              <Skeleton variant="text" tone={innerTone} className={`h-3.5 ${titleWidth} max-w-[60%]`} />
              <Skeleton tone={innerTone} className="h-4 w-20 shrink-0" />
            </div>
          );
        }
        return (
          <div key={idx} className={`${itemSurfaceClass} flex items-start justify-between gap-3`}>
            <div className="flex items-start gap-2.5 min-w-0 flex-1">
              {renderAvatar && <Skeleton variant="circle" tone={innerTone} className="h-8 w-8 shrink-0" />}
              <div className="flex flex-col gap-1.5 min-w-0 flex-1">
                <Skeleton tone={innerTone} className={`h-3.5 ${titleWidth} max-w-full`} />
                {spec.subtitleLines > 0 && (
                  <Skeleton variant="text" tone={innerTone} lines={spec.subtitleLines} className="max-w-[92%]" />
                )}
              </div>
            </div>
            {renderBadge && <Skeleton variant="pill" tone={innerTone} className="h-5 w-16 shrink-0" />}
          </div>
        );
      })}
    </div>
  );
};

export interface SkeletonCardGridProps {
  count?: number;
  columns?: SkeletonCardGridColumns;
  variant?: SkeletonCardGridVariant;
  label?: string;
  testId?: string;
  className?: string;
}

export const SkeletonCardGrid: React.FC<SkeletonCardGridProps> = ({
  count = 4,
  columns = 2,
  variant = 'selectable',
  label,
  testId,
  className = '',
}) => {
  const safeCount = Math.max(1, Math.min(12, Math.floor(count)));
  return (
    <div
      role={label ? 'status' : undefined}
      aria-busy={label ? 'true' : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : 'true'}
      data-testid={testId}
      className={`grid ${resolveSkeletonCardGridColumnsClass(columns)} gap-3 ${className}`}
    >
      {label && <span className="sr-only">{label}</span>}
      {Array.from({ length: safeCount }).map((_, idx) => (
        <div
          key={idx}
          className={`p-3 rounded-[var(--radius-card)] border border-[var(--border-hair)] flex flex-col justify-between gap-2 min-w-0 ${
            variant === 'alert' ? 'bg-[var(--bg-sunken)]/60' : 'bg-[var(--bg-surface)]'
          }`}
        >
          <div className="flex items-center justify-between gap-2">
            <Skeleton className="h-4 w-28 max-w-[65%]" />
            {variant !== 'summary' && <Skeleton variant="pill" className="h-5 w-16 shrink-0" />}
          </div>
          {variant !== 'summary' && <Skeleton variant="text" lines={variant === 'selectable' ? 2 : 1} />}
        </div>
      ))}
    </div>
  );
};

export interface SkeletonListRowProps {
  columns?: number;
  rowIndex?: number;
  mode?: 'table' | 'grid' | 'mobile';
  showLeadingGlyph?: boolean;
  showTrailingBadge?: boolean;
  columnAlignments?: ReadonlyArray<'left' | 'right' | undefined>;
  testId?: string;
}

export const SkeletonListRow: React.FC<SkeletonListRowProps> = ({
  columns = 4,
  rowIndex = 0,
  mode = 'grid',
  showLeadingGlyph = true,
  showTrailingBadge = true,
  columnAlignments,
  testId,
}) => {
  if (mode === 'mobile') {
    return (
      <div aria-hidden="true" data-testid={testId} className="p-3 flex flex-col gap-2">
        <div className="flex items-center justify-between gap-3">
          <div className="flex items-center gap-2 min-w-0 flex-1">
            {showLeadingGlyph && <Skeleton variant="circle" className="h-6 w-6 shrink-0" />}
            <Skeleton className="h-4 w-1/2 max-w-[180px]" />
          </div>
          {showTrailingBadge && <Skeleton variant="pill" className="h-5 w-16 shrink-0" />}
        </div>
        <Skeleton variant="text" lines={2} />
      </div>
    );
  }

  const renderCell = (cIdx: number): React.ReactNode => {
    const kind = resolveSkeletonRowColumnKind(cIdx, columns, {
      hasLeadingPrimary: true,
      hasTrailingBadge: showTrailingBadge,
    });
    const alignRight = columnAlignments?.[cIdx] === 'right';
    if (kind === 'badge') {
      return (
        <div className={`flex ${alignRight ? 'justify-end' : 'justify-start'}`}>
          <Skeleton variant="pill" className="h-5 w-20" />
        </div>
      );
    }
    return <Skeleton className={`h-4 ${getSkeletonCellWidthClass(rowIndex, cIdx)}`} />;
  };

  if (mode === 'table') {
    return (
      <tr aria-busy="true" data-testid={testId}>
        {Array.from({ length: columns }).map((_, cIdx) => (
          <td key={cIdx} className="px-3.5 py-3">
            {renderCell(cIdx)}
          </td>
        ))}
      </tr>
    );
  }

  return (
    <div
      aria-hidden="true"
      data-testid={testId}
      className="px-4 py-3 grid gap-4 items-center"
      style={{ gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))` }}
    >
      {Array.from({ length: columns }).map((_, cIdx) => (
        <div key={cIdx} className="min-w-0">
          {renderCell(cIdx)}
        </div>
      ))}
    </div>
  );
};

export const SkeletonTable: React.FC<{
  rows?: number;
  columns?: number;
  showLeadingGlyph?: boolean;
  showTrailingBadge?: boolean;
  className?: string;
}> = ({ rows = 4, columns = 4, showLeadingGlyph = true, showTrailingBadge = true, className = '' }) => (
  <div aria-hidden="true" className={`${CARD_SURFACE} overflow-hidden ${className}`}>
    <div className="md:hidden divide-y divide-[var(--border-hair)]">
      {Array.from({ length: Math.min(rows, 3) }).map((_, idx) => (
        <SkeletonListRow
          key={idx}
          mode="mobile"
          rowIndex={idx}
          showLeadingGlyph={showLeadingGlyph}
          showTrailingBadge={showTrailingBadge}
        />
      ))}
    </div>
    <div className="hidden md:block">
      <div
        className="bg-[var(--bg-sunken)] border-b border-[var(--border-hair)] px-4 py-2.5 grid gap-4"
        style={{ gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))` }}
      >
        {Array.from({ length: columns }).map((_, cIdx) => (
          <Skeleton key={cIdx} variant="text" tone="contrast" animated={false} className="h-3 w-3/5" />
        ))}
      </div>
      <div className="divide-y divide-[var(--border-hair)]">
        {Array.from({ length: rows }).map((_, rIdx) => (
          <SkeletonListRow
            key={rIdx}
            mode="grid"
            columns={columns}
            rowIndex={rIdx}
            showLeadingGlyph={showLeadingGlyph}
            showTrailingBadge={showTrailingBadge}
          />
        ))}
      </div>
    </div>
  </div>
);

export const PerformanceDashboardSkeleton: React.FC<{ label?: string }> = ({
  label = 'Loading observability telemetry…',
}) => (
  <div role="status" aria-busy="true" aria-label={label} data-testid="performance-dashboard-skeleton">
    <span className="sr-only">{label}</span>
    <SkeletonCard showHeader showAction>
      <div className="flex flex-col gap-4">
        <SkeletonCardGrid count={3} columns={3} variant="selectable" />
        <Skeleton className="h-56 w-full" />
        <SkeletonTable rows={3} columns={5} />
      </div>
    </SkeletonCard>
  </div>
);

export const WorkspaceSkeleton: React.FC<{
  workspace?: WorkspaceSkeletonKind;
  label?: string;
}> = ({ workspace = 'generic', label = 'Loading workspace…' }) => {
  const preset = resolveWorkspaceSkeletonPreset(workspace);
  return (
    <div
      role="status"
      aria-busy="true"
      aria-label={label}
      data-testid="workspace-skeleton"
      data-workspace={preset.kind}
      className="flex flex-col gap-4 skeleton-reveal-delayed"
    >
      <span className="sr-only">{label}</span>
      <SkeletonCard showHeader={false} className="p-0">
        <div className="flex items-center justify-between gap-3">
          <Skeleton className="h-5 w-52 max-w-full" />
          <Skeleton variant="pill" className="h-8 w-36 shrink-0" />
        </div>
      </SkeletonCard>
      {preset.metricCount > 0 && (
        <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
          {Array.from({ length: preset.metricCount }).map((_, idx) => (
            <SkeletonMetric key={idx} />
          ))}
        </div>
      )}
      {preset.kind === 'platform' ? (
        <PerformanceDashboardSkeleton label={label} />
      ) : (
        <SkeletonCard showHeader>
          <SkeletonTable rows={preset.primaryTableRows} columns={preset.primaryTableColumns} />
        </SkeletonCard>
      )}
    </div>
  );
};
