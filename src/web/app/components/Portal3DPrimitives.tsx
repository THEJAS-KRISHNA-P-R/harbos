import React, { Suspense, lazy, useEffect, useId, useState } from 'react';
import { HarbourLoader } from '@web/ui/HarbourLoader.tsx';

const LazyShip3DCanvas = lazy(() => import('./ship3d/Ship3DCanvas.tsx'));
const TABLET_DESKTOP_MQ = '(min-width: 640px)';

function useShowShip3D(): boolean {
  const [show, setShow] = useState<boolean>(() =>
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia(TABLET_DESKTOP_MQ).matches
      : false
  );

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mq = window.matchMedia(TABLET_DESKTOP_MQ);
    const onChange = (e: MediaQueryListEvent) => setShow(e.matches);
    setShow(mq.matches);
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);

  return show;
}

export const FluidOceanBackdrop: React.FC = React.memo(() => (
  <div
    aria-hidden="true"
    className="portal-backdrop-layer pointer-events-none fixed inset-0 overflow-hidden select-none z-0"
  >
    <div className="portal-orb-a absolute -top-24 -left-24 w-96 h-96 rounded-full" />
    <div className="portal-orb-b absolute -bottom-24 -right-20 w-96 h-96 rounded-full" />
    <svg
      viewBox="0 0 1440 240"
      preserveAspectRatio="none"
      className="portal-wave-a absolute bottom-0 -left-8 w-[110%] h-44 sm:h-56 opacity-[0.07] text-[var(--brand)]"
    >
      <path fill="currentColor" d="M0,150 C260,85 480,200 760,135 C1040,75 1240,165 1440,115 L1440,240 L0,240 Z" />
    </svg>
    <svg
      viewBox="0 0 1440 200"
      preserveAspectRatio="none"
      className="portal-wave-b absolute bottom-0 -left-6 w-[110%] h-32 sm:h-40 opacity-[0.05] text-[var(--decor-aqua)]"
    >
      <path fill="currentColor" d="M0,120 C310,175 580,68 900,126 C1160,172 1320,92 1440,110 L1440,200 L0,200 Z" />
    </svg>
  </div>
));
FluidOceanBackdrop.displayName = 'FluidOceanBackdrop';

export const Harbour3DStage: React.FC = React.memo(() => {
  const showShip = useShowShip3D();
  if (!showShip) return null;
  return (
    <div className="fixed inset-0 z-[1] overflow-hidden">
      <Suspense fallback={null}>
        <LazyShip3DCanvas />
      </Suspense>
    </div>
  );
});
Harbour3DStage.displayName = 'Harbour3DStage';

export interface TactileInput3DProps extends React.InputHTMLAttributes<HTMLInputElement> {
  label: string;
  hint?: string | undefined;
  error?: string | undefined;
  mono?: boolean | undefined;
  leadingIcon?: React.ReactNode | undefined;
  trailingAction?: React.ReactNode | undefined;
}

export const TactileInput3D: React.FC<TactileInput3DProps> = ({
  label,
  hint,
  error,
  mono = false,
  leadingIcon,
  trailingAction,
  id,
  className = '',
  ...rest
}) => {
  const autoId = useId();
  const inputId = id ?? autoId;
  const descId = error ? `${inputId}-error` : hint ? `${inputId}-hint` : undefined;

  return (
    <div className="flex flex-col gap-1.5">
      <label htmlFor={inputId} className="text-xs font-semibold text-[var(--text-secondary)] leading-tight">
        {label}
      </label>
      <div
        data-invalid={error ? 'true' : undefined}
        className="group portal-3d-input rounded-xl min-h-[44px] px-3 flex items-center gap-2"
      >
        {leadingIcon && (
          <span
            aria-hidden="true"
            className={`shrink-0 transition-colors inline-flex items-center ${
              error ? 'text-[var(--danger)]' : 'text-[var(--text-muted)] group-focus-within:text-[var(--brand)]'
            }`}
          >
            {leadingIcon}
          </span>
        )}
        <input
          id={inputId}
          aria-invalid={error ? 'true' : undefined}
          aria-describedby={descId}
          {...rest}
          className={`w-full min-w-0 bg-transparent text-sm text-[var(--text-primary)] placeholder:text-[var(--text-muted)]/70 focus:outline-none focus-visible:outline-none ${
            mono ? 'font-mono-code tabular-nums' : ''
          } ${className}`}
        />
        {trailingAction && <div className="shrink-0 flex items-center">{trailingAction}</div>}
      </div>
      {error ? (
        <p id={`${inputId}-error`} role="alert" className="text-xs font-medium text-[var(--danger-fg)] leading-snug">
          {error}
        </p>
      ) : hint ? (
        <p id={`${inputId}-hint`} className="text-xs text-[var(--text-muted)] leading-snug">
          {hint}
        </p>
      ) : null}
    </div>
  );
};

export interface OtpKeycapSlotsProps {
  label: string;
  value: string;
  onChange: (digits: string) => void;
  hint?: string | undefined;
  error?: string | undefined;
  disabled?: boolean | undefined;
  shakeKey?: number | undefined;
  autoFocus?: boolean | undefined;
}

export const OtpKeycapSlots: React.FC<OtpKeycapSlotsProps> = ({
  label,
  value,
  onChange,
  hint,
  error,
  disabled = false,
  shakeKey = 0,
  autoFocus = false,
}) => {
  const inputId = useId();
  const [focused, setFocused] = useState(false);
  const digits = value.replace(/\D/g, '').slice(0, 6);
  const activeIndex = Math.min(digits.length, 5);
  const descId = error ? `${inputId}-error` : hint ? `${inputId}-hint` : undefined;

  return (
    <div className="flex flex-col gap-2">
      <label htmlFor={inputId} className="text-xs font-semibold text-[var(--text-secondary)] leading-tight">
        {label}
      </label>
      <div
        key={shakeKey > 0 ? `otp-shake-${shakeKey}` : 'otp-static'}
        className={`relative ${shakeKey > 0 ? 'animate-error-shake' : ''}`}
      >
        <input
          id={inputId}
          type="text"
          inputMode="numeric"
          autoComplete="one-time-code"
          autoFocus={autoFocus}
          maxLength={6}
          disabled={disabled}
          aria-invalid={error ? 'true' : undefined}
          aria-describedby={descId}
          value={digits}
          onFocus={() => setFocused(true)}
          onBlur={() => setFocused(false)}
          onChange={(e) => onChange(e.target.value.replace(/\D/g, '').slice(0, 6))}
          className="portal-3d-otp-input absolute inset-0 w-full h-full opacity-0 cursor-text z-10 focus:outline-none focus-visible:outline-none disabled:cursor-not-allowed"
        />
        <div aria-hidden="true" className={`grid grid-cols-6 gap-2 ${disabled ? 'opacity-65' : ''}`}>
          {[0, 1, 2, 3, 4, 5].map((idx) => {
            const ch = digits[idx] ?? '';
            const isActive = focused && !disabled && idx === activeIndex;
            return (
              <div
                key={idx}
                data-active={isActive ? 'true' : 'false'}
                data-filled={ch ? 'true' : 'false'}
                data-invalid={error ? 'true' : undefined}
                className="portal-3d-keycap h-12 rounded-xl flex items-center justify-center font-mono-code text-lg font-bold tabular-nums text-[var(--text-primary)] select-none"
              >
                {ch || (
                  <span
                    className={`w-1.5 h-1.5 rounded-full transition-opacity ${
                      isActive ? 'bg-[var(--brand)] opacity-80' : 'bg-[var(--border-strong)] opacity-35'
                    }`}
                  />
                )}
              </div>
            );
          })}
        </div>
      </div>
      {error ? (
        <p id={`${inputId}-error`} role="alert" className="text-xs font-medium text-[var(--danger-fg)] leading-snug">
          {error}
        </p>
      ) : hint ? (
        <p id={`${inputId}-hint`} className="text-xs text-[var(--text-muted)] leading-snug">
          {hint}
        </p>
      ) : null}
    </div>
  );
};

export interface TactileButton3DProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  loading?: boolean;
  icon?: React.ReactNode;
}

export const TactileButton3D: React.FC<TactileButton3DProps> = ({
  loading = false,
  icon,
  children,
  disabled,
  className = '',
  ...rest
}) => (
  <button
    disabled={disabled || loading}
    aria-busy={loading ? 'true' : undefined}
    {...rest}
    className={`portal-3d-btn w-full min-h-[46px] px-5 rounded-xl inline-flex items-center justify-center gap-2 text-sm font-semibold tracking-tight cursor-pointer whitespace-nowrap ${className}`}
  >
    {loading ? (
      <HarbourLoader variant="inline" label="Working" />
    ) : (
      icon && <span className="shrink-0 inline-flex items-center">{icon}</span>
    )}
    <span>{children}</span>
  </button>
);
