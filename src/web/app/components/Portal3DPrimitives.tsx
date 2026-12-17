import React, { useId, useRef, useState } from 'react';
import { Loader2 } from 'lucide-react';
import {
  AuctionGavelBellIcon,
  DockScaleIcon,
  MaritimeCrestSvgEmblem,
  StatutorySealIcon,
} from '@web/ui/index.tsx';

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
    rigRef.current.style.setProperty('--rx', `${(-ny * 10).toFixed(2)}deg`);
    rigRef.current.style.setProperty('--ry', `${(nx * 12).toFixed(2)}deg`);
  };

  const handlePointerLeave = (): void => {
    if (!rigRef.current) return;
    rigRef.current.style.setProperty('--rx', '0deg');
    rigRef.current.style.setProperty('--ry', '0deg');
  };

  return (
    <div className="flex flex-col items-center lg:items-start gap-7 w-full">
      <div className="text-center lg:text-left max-w-md">
        <h2 className="text-2xl sm:text-3xl lg:text-4xl font-bold tracking-tight leading-tight text-[var(--text-primary)] text-balance-heading">
          {tagline}
        </h2>
        <p className="mt-3 text-sm text-[var(--text-secondary)] leading-relaxed">
          Quay weighing, live auction clearing, and instant Act 16 settlement in one clear workflow.
        </p>
      </div>

      <div
        onPointerMove={handlePointerMove}
        onPointerLeave={handlePointerLeave}
        className="portal-3d-scene hidden lg:block w-full max-w-md pt-7 pb-9 px-4 select-none"
      >
        <div ref={rigRef} className="portal-3d-rig">
          <div
            aria-hidden="true"
            className="portal-3d-glass-tile portal-3d-float-a absolute -top-5 -right-3 z-20 rounded-xl px-3.5 py-2.5 flex items-center gap-2.5"
          >
            <span className="portal-tile-cobalt w-8 h-8 rounded-lg inline-flex items-center justify-center shrink-0">
              <DockScaleIcon size={17} />
            </span>
            <div className="leading-tight">
              <div className="text-xs font-bold text-[var(--text-primary)]">Exact Gram Lock</div>
              <div className="text-[11px] text-[var(--text-muted)]">BLE &amp; Offline Quay</div>
            </div>
          </div>

          <div className="portal-3d-slab rounded-2xl p-6 text-white">
            <div className="flex items-center justify-between gap-3">
              <div className="flex items-center gap-3">
                <MaritimeCrestSvgEmblem size={40} className="rounded-[11px] ring-1 ring-white/25 shadow-md" />
                <div className="leading-tight">
                  <div className="text-sm font-bold text-white">Harbour Clearing Vault</div>
                  <div className="text-[11px] text-[var(--hero-ink-soft)]">Double-entry · SHA-256 chained</div>
                </div>
              </div>
              <span className="font-mono-code text-[11px] font-semibold text-[var(--hero-ink-soft)] px-2 py-0.5 rounded-md bg-white/10 border border-white/15">
                Act 16
              </span>
            </div>

            <div className="mt-6 grid grid-cols-3 gap-2">
              {[
                { icon: <DockScaleIcon size={16} />, step: '1. Weigh', detail: 'Crate lock', accent: 'bg-[var(--hero-accent)]' },
                { icon: <AuctionGavelBellIcon size={16} />, step: '2. Auction', detail: 'Live pit', accent: 'bg-[var(--hero-amber)]' },
                { icon: <StatutorySealIcon size={16} />, step: '3. Settle', detail: '95 / 5 split', accent: 'bg-white' },
              ].map(({ icon, step, detail, accent }) => (
                <div
                  key={step}
                  className="rounded-xl bg-white/10 border border-white/15 px-3 py-2.5 flex flex-col gap-1.5"
                >
                  <div className="flex items-center justify-between">
                    <span className="text-[var(--hero-accent)]">{icon}</span>
                    <span className={`w-1.5 h-1.5 rounded-full ${accent}`} />
                  </div>
                  <div>
                    <span className="block text-xs font-semibold text-white leading-tight">{step}</span>
                    <span className="block text-[11px] text-[var(--hero-ink-sub)] leading-tight">{detail}</span>
                  </div>
                </div>
              ))}
            </div>

            <div className="mt-5 pt-4 border-t border-white/15">
              <div className="flex items-center justify-between text-[11px] text-[var(--hero-ink-sub)] mb-1.5">
                <span>Fisher Net Settlement</span>
                <span className="font-mono-code font-semibold text-white">95% · 5% Statutory</span>
              </div>
              <div className="h-1.5 w-full rounded-full bg-white/15 overflow-hidden flex">
                <span className="h-full w-11/12 bg-[var(--hero-accent)] rounded-full" />
              </div>
            </div>
          </div>

          <div
            aria-hidden="true"
            className="portal-3d-glass-tile portal-3d-float-b absolute -bottom-5 -left-3 z-20 rounded-xl px-3.5 py-2.5 flex items-center gap-2.5"
          >
            <span className="portal-tile-navy w-8 h-8 rounded-lg inline-flex items-center justify-center shrink-0">
              <StatutorySealIcon size={17} />
            </span>
            <div className="leading-tight">
              <div className="text-xs font-bold text-[var(--text-primary)]">Zero-Seed Isolation</div>
              <div className="text-[11px] text-[var(--text-muted)]">RLS Per Harbour</div>
            </div>
          </div>

          <div
            aria-hidden="true"
            className="portal-3d-ground-shadow h-7 w-5/6 mx-auto mt-5 rounded-full blur-md"
          />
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
