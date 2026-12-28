import React from 'react';

export type HarbourLoaderVariant = 'inline' | 'panel' | 'fullscreen';

export interface HarbourLoaderProps {
  /** Layout size: `inline` for buttons/rows, `panel` inside cards/views, `fullscreen` for boot/rehydration */
  variant?: HarbourLoaderVariant;
  /** Accessible status label (also shown visually in panel/fullscreen modes) */
  label?: string;
  /** Optional secondary line in panel/fullscreen modes */
  sublabel?: string;
  /** Optional test ID */
  testId?: string;
  className?: string;
}

/**
 * Lightweight HarbourOS custom maritime arc loader.
 * - Uses strictly two SVG strokes and GPU-composited `transform: rotate(...)`
 * - Zero JS animation loops, zero blur filters, zero layout shift (`contain: layout style paint`)
 * - Respects `prefers-reduced-motion` via calm opacity pulse in tokens.css
 */
export const HarbourLoader: React.FC<HarbourLoaderProps> = ({
  variant = 'panel',
  label = 'Loading…',
  sublabel,
  testId,
  className = '',
}) => {
  if (variant === 'inline') {
    return (
      <span
        role="status"
        aria-live="polite"
        aria-label={label}
        data-testid={testId}
        className={`harbour-loader-wrap inline-flex items-center justify-center shrink-0 w-4 h-4 ${className}`}
      >
        <svg
          viewBox="0 0 24 24"
          className="harbour-loader-svg harbour-loader-spin w-4 h-4"
          fill="none"
          aria-hidden="true"
        >
          <circle
            cx="12"
            cy="12"
            r="9"
            stroke="currentColor"
            strokeOpacity="0.24"
            strokeWidth="2.5"
          />
          <path
            d="M21 12a9 9 0 0 0-9-9"
            stroke="currentColor"
            strokeWidth="2.5"
            strokeLinecap="round"
          />
        </svg>
      </span>
    );
  }

  const ringSvg = (
    <div className="harbour-loader-mark relative w-11 h-11 shrink-0 flex items-center justify-center">
      <svg
        viewBox="0 0 44 44"
        className="harbour-loader-svg harbour-loader-spin w-11 h-11"
        fill="none"
        aria-hidden="true"
      >
        <circle
          cx="22"
          cy="22"
          r="17"
          stroke="var(--navy-200)"
          strokeWidth="3"
        />
        <path
          d="M22 5a17 17 0 0 1 17 17"
          stroke="var(--brand)"
          strokeWidth="3"
          strokeLinecap="round"
        />
        <path
          d="M22 39a17 17 0 0 1-14.72-8.5"
          stroke="var(--decor-aqua)"
          strokeWidth="3"
          strokeLinecap="round"
          strokeOpacity="0.65"
        />
      </svg>
      <span
        aria-hidden="true"
        className="harbour-loader-core absolute w-2 h-2 rounded-full bg-[var(--brand)]"
      />
    </div>
  );

  if (variant === 'fullscreen') {
    return (
      <div
        role="status"
        aria-live="polite"
        aria-busy="true"
        data-testid={testId ?? 'harbour-fullscreen-loader'}
        className={`harbour-loader-wrap fixed inset-0 z-50 bg-[var(--bg-app)] flex flex-col items-center justify-center gap-4 px-6 animate-page-enter ${className}`}
      >
        {ringSvg}
        <div className="flex flex-col items-center gap-1 text-center">
          <p className="text-sm font-semibold tracking-tight text-[var(--text-primary)]">
            {label}
          </p>
          {sublabel && (
            <p className="text-xs text-[var(--text-muted)] max-w-xs">{sublabel}</p>
          )}
        </div>
      </div>
    );
  }

  return (
    <div
      role="status"
      aria-live="polite"
      aria-busy="true"
      data-testid={testId ?? 'harbour-panel-loader'}
      className={`harbour-loader-wrap flex flex-col items-center justify-center gap-3 py-8 px-4 text-center ${className}`}
    >
      {ringSvg}
      <div className="flex flex-col items-center gap-1">
        <p className="text-xs font-semibold text-[var(--text-primary)]">{label}</p>
        {sublabel && (
          <p className="text-[11.5px] text-[var(--text-muted)] max-w-xs">{sublabel}</p>
        )}
      </div>
    </div>
  );
};
