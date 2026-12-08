import React from 'react';
import { MapPin, ChevronRight } from 'lucide-react';
import type { BreadcrumbSegment } from '@web/lib/workspace-context.ts';
import type { WorkspaceGroup } from '@web/lib/command-palette.ts';

export interface WorkspaceBreadcrumbsProps {
  segments: ReadonlyArray<BreadcrumbSegment>;
  onClickTenant?: (() => void) | undefined;
  onClickGroup?: ((groupId: WorkspaceGroup) => void) | undefined;
}

export const WorkspaceBreadcrumbs: React.FC<WorkspaceBreadcrumbsProps> = ({
  segments,
  onClickTenant,
  onClickGroup,
}) => {
  if (segments.length === 0) return null;

  return (
    <nav
      aria-label="Workspace breadcrumb"
      data-testid="workspace-breadcrumbs"
      className="no-print min-w-0"
    >
      <ol className="flex items-center gap-1 sm:gap-1.5 text-xs sm:text-[13px] text-[var(--text-muted)] overflow-hidden whitespace-nowrap">
        {segments.map((segment, index) => {
          const isLast = index === segments.length - 1 || Boolean(segment.current);
          const isTenantClickable = segment.kind === 'tenant' && Boolean(onClickTenant);
          const isGroupClickable =
            segment.kind === 'group' && Boolean(segment.groupId) && Boolean(onClickGroup);

          return (
            <li
              key={segment.id}
              className={`${
                isLast ? 'inline-flex shrink-0' : 'hidden sm:inline-flex min-w-0'
              } items-center gap-1 sm:gap-1.5 max-w-full`}
            >
              {index > 0 && (
                <ChevronRight
                  className="hidden sm:inline-block w-3.5 h-3.5 text-[var(--text-muted)] opacity-50 shrink-0"
                  aria-hidden="true"
                />
              )}

              {isLast ? (
                <span
                  aria-current="page"
                  data-testid="breadcrumb-current"
                  className="font-bold text-[var(--text-primary)] tracking-[-0.01em] truncate max-w-[170px] sm:max-w-none"
                >
                  {segment.label}
                </span>
              ) : isTenantClickable ? (
                <button
                  type="button"
                  data-testid="breadcrumb-tenant"
                  onClick={onClickTenant}
                  className="inline-flex items-center gap-1.5 font-bold text-[var(--text-primary)] hover:text-[var(--brand)] border-b-2 border-transparent hover:border-[var(--brand)] pb-0.5 transition-colors cursor-pointer truncate max-w-[200px] xl:max-w-[280px]"
                  title={segment.label}
                >
                  <MapPin className="w-3.5 h-3.5 shrink-0 text-[var(--brand)]" aria-hidden="true" />
                  <span className="truncate">{segment.label}</span>
                </button>
              ) : isGroupClickable ? (
                <button
                  type="button"
                  data-testid="breadcrumb-group"
                  onClick={() => onClickGroup?.(segment.groupId!)}
                  className="font-medium text-[var(--text-secondary)] hover:text-[var(--brand)] transition-colors cursor-pointer truncate max-w-[130px] xl:max-w-[190px]"
                  title={`Quick jump within ${segment.label}`}
                >
                  {segment.label}
                </button>
              ) : (
                <span
                  data-testid={`breadcrumb-${segment.kind}`}
                  className="inline-flex items-center gap-1.5 font-semibold text-[var(--text-secondary)] truncate max-w-[200px] xl:max-w-[280px]"
                >
                  {segment.kind === 'tenant' && (
                    <MapPin className="w-3.5 h-3.5 shrink-0 text-[var(--brand)]" aria-hidden="true" />
                  )}
                  <span className="truncate">{segment.label}</span>
                </span>
              )}
            </li>
          );
        })}
      </ol>
    </nav>
  );
};
