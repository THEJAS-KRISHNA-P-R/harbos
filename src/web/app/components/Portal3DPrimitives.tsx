import React, { useId, useRef, useState } from 'react';
import { Loader2 } from 'lucide-react';

export const FluidOceanBackdrop: React.FC = () => (
  <div aria-hidden="true" className="pointer-events-none fixed inset-0 overflow-hidden select-none z-0">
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
);

export const Harbour3DStage: React.FC<{ tagline: string }> = ({ tagline }) => {
  const rigRef = useRef<HTMLDivElement>(null);

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>): void => {
    if (e.pointerType !== 'mouse' || !rigRef.current) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const nx = (e.clientX - rect.left) / rect.width - 0.5;
    const ny = (e.clientY - rect.top) / rect.height - 0.5;
    rigRef.current.style.setProperty('--rx', `${(4 - ny * 12).toFixed(2)}deg`);
    rigRef.current.style.setProperty('--ry', `${(-6 + nx * 14).toFixed(2)}deg`);
    rigRef.current.style.setProperty('--mx', `${(50 + nx * 42).toFixed(1)}%`);
    rigRef.current.style.setProperty('--my', `${(50 + ny * 42).toFixed(1)}%`);
  };

  const handlePointerLeave = (): void => {
    if (!rigRef.current) return;
    rigRef.current.style.setProperty('--rx', '4deg');
    rigRef.current.style.setProperty('--ry', '-6deg');
    rigRef.current.style.setProperty('--mx', '24%');
    rigRef.current.style.setProperty('--my', '18%');
  };

  return (
    <div className="flex flex-col items-center lg:items-start gap-8 w-full">
      <h2 className="text-center lg:text-left max-w-md text-3xl lg:text-4xl font-bold tracking-tight leading-[1.12] text-[var(--text-primary)] text-balance-heading">
        {tagline}
      </h2>

      <div
        aria-hidden="true"
        onPointerMove={handlePointerMove}
        onPointerLeave={handlePointerLeave}
        className="portal-3d-scene hidden lg:block w-full max-w-[420px] py-3 pr-4 select-none"
      >
        <div ref={rigRef} className="portal-3d-rig">
          <div className="portal-3d-monolith relative h-[236px] flex items-center justify-center">
            {/* Architectural bathymetric contour lines & coastal survey grid */}
            <svg
              viewBox="0 0 420 236"
              fill="none"
              className="absolute inset-0 w-full h-full rounded-[22px] pointer-events-none"
            >
              <g stroke="white" strokeOpacity="0.09" strokeWidth="1">
                <circle cx="210" cy="118" r="58" />
                <circle cx="210" cy="118" r="96" strokeDasharray="3 5" />
                <circle cx="210" cy="118" r="136" />
                <line x1="210" y1="16" x2="210" y2="220" />
                <line x1="36" y1="118" x2="384" y2="118" />
              </g>

              {/* Calm coastal horizon contours */}
              <path
                d="M0 176C68 156 122 192 210 172C298 152 354 186 420 168"
                stroke="var(--hero-accent)"
                strokeOpacity="0.34"
                strokeWidth="1.4"
              />
              <path
                d="M0 198C84 182 146 212 224 194C302 176 362 204 420 190"
                stroke="white"
                strokeOpacity="0.14"
                strokeWidth="1.15"
              />
              <path
                d="M28 24V34H38M392 24V34H382M28 212V202H38M392 212V202H382"
                stroke="white"
                strokeOpacity="0.22"
                strokeWidth="1.25"
                strokeLinecap="round"
              />
            </svg>

            {/* Mid-plane halo ring + elevated compass instrument in 3D Z-space */}
            <div className="portal-3d-ring-mid absolute w-[152px] h-[152px] rounded-full pointer-events-none" />
            <div className="portal-3d-compass-bezel relative w-[108px] h-[108px] rounded-full flex items-center justify-center">
              <svg viewBox="0 0 88 88" fill="none" className="w-[84px] h-[84px]">
                <circle cx="44" cy="44" r="38" stroke="white" strokeOpacity="0.2" strokeWidth="1" />
                <circle cx="44" cy="44" r="30" stroke="var(--hero-accent)" strokeOpacity="0.45" strokeWidth="1.1" strokeDasharray="2 4" />
                <path
                  d="M44 10L48.5 39.5L44 44L39.5 39.5L44 10Z"
                  fill="var(--hero-accent)"
                />
                <path
                  d="M44 78L48.5 48.5L44 44L39.5 48.5L44 78Z"
                  fill="white"
                  fillOpacity="0.35"
                />
                <path
                  d="M14 44L39.5 41L44 44L39.5 47L14 44Z"
                  fill="white"
                  fillOpacity="0.22"
                />
                <path
                  d="M74 44L48.5 41L44 44L48.5 47L74 44Z"
                  fill="white"
                  fillOpacity="0.22"
                />
                <circle cx="44" cy="44" r="4.5" fill="white" />
              </svg>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};

export interface TactileInput3DProps extends React.InputHTMLAttributes<HTMLInputElement> {
  label: string;
  hint?: string;
  mono?: boolean;
  leadingIcon?: React.ReactNode;
}

export const TactileInput3D: React.FC<TactileInput3DProps> = ({
  label,
  hint,
  mono = false,
  leadingIcon,
  id,
  className = '',
  ...rest
}) => {
  const autoId = useId();
  const inputId = id ?? autoId;

  return (
    <div className="flex flex-col gap-1.5">
      <label htmlFor={inputId} className="text-xs font-semibold text-[var(--text-secondary)] leading-tight">
        {label}
      </label>
      <div className="group portal-3d-input rounded-xl min-h-[44px] px-3 flex items-center gap-2.5">
        {leadingIcon && (
          <span
            aria-hidden="true"
            className="shrink-0 text-[var(--text-muted)] group-focus-within:text-[var(--brand)] transition-colors inline-flex items-center"
          >
            {leadingIcon}
          </span>
        )}
        <input
          id={inputId}
          {...rest}
          className={`w-full min-w-0 bg-transparent text-sm text-[var(--text-primary)] placeholder:text-[var(--text-muted)]/70 focus:outline-none focus-visible:outline-none ${
            mono ? 'font-mono-code tabular-nums' : ''
          } ${className}`}
        />
      </div>
      {hint && <p className="text-xs text-[var(--text-muted)] leading-snug">{hint}</p>}
    </div>
  );
};

export interface OtpKeycapSlotsProps {
  label: string;
  value: string;
  onChange: (digits: string) => void;
}

export const OtpKeycapSlots: React.FC<OtpKeycapSlotsProps> = ({ label, value, onChange }) => {
  const inputId = useId();
  const [focused, setFocused] = useState(false);
  const digits = value.replace(/\D/g, '').slice(0, 6);
  const activeIndex = Math.min(digits.length, 5);

  return (
    <div className="flex flex-col gap-2">
      <label htmlFor={inputId} className="text-xs font-semibold text-[var(--text-secondary)] leading-tight">
        {label}
      </label>
      <div className="relative">
        <input
          id={inputId}
          type="text"
          inputMode="numeric"
          autoComplete="one-time-code"
          maxLength={6}
          value={digits}
          onFocus={() => setFocused(true)}
          onBlur={() => setFocused(false)}
          onChange={(e) => onChange(e.target.value.replace(/\D/g, '').slice(0, 6))}
          className="portal-3d-otp-input absolute inset-0 w-full h-full opacity-0 cursor-text z-10 focus:outline-none focus-visible:outline-none"
        />
        <div aria-hidden="true" className="grid grid-cols-6 gap-2">
          {[0, 1, 2, 3, 4, 5].map((idx) => {
            const ch = digits[idx] ?? '';
            const isActive = focused && idx === activeIndex;
            return (
              <div
                key={idx}
                data-active={isActive ? 'true' : 'false'}
                data-filled={ch ? 'true' : 'false'}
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
    {...rest}
    className={`portal-3d-btn w-full min-h-[46px] px-5 rounded-xl inline-flex items-center justify-center gap-2 text-sm font-semibold tracking-tight cursor-pointer whitespace-nowrap ${className}`}
  >
    {loading ? (
      <Loader2 className="w-4 h-4 animate-spin shrink-0" aria-hidden="true" />
    ) : (
      icon && <span className="shrink-0 inline-flex items-center">{icon}</span>
    )}
    <span>{children}</span>
  </button>
);
