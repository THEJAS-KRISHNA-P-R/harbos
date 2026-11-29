import React from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  Lock,
  PackageOpen,
  ShieldCheck,
} from 'lucide-react';

export type MomentIllustrationVariant =
  | 'empty-lots'
  | 'empty-bidding'
  | 'all-inspected'
  | 'reconciled-utr'
  | 'chain-verified'
  | 'unfit-quarantine';

export const MomentIllustrationScene: React.FC<{
  variant: MomentIllustrationVariant;
  size?: number;
  className?: string;
}> = ({ variant, size = 48, className = '' }) => {
  const iconSize = Math.max(18, Math.round(size * 0.46));

  const toneClass =
    variant === 'unfit-quarantine'
      ? 'bg-[var(--danger-bg)] text-[var(--danger)] border-[var(--danger)]/25'
      : variant === 'reconciled-utr' || variant === 'chain-verified'
        ? 'bg-[var(--brand-soft)] text-[var(--brand)] border-[var(--navy-200)]'
        : 'bg-[var(--bg-sunken)] text-[var(--text-secondary)] border-[var(--border-hair)]';

  const Icon =
    variant === 'empty-lots'
      ? PackageOpen
      : variant === 'empty-bidding'
        ? Clock
        : variant === 'all-inspected'
          ? ShieldCheck
          : variant === 'reconciled-utr'
            ? CheckCircle2
            : variant === 'chain-verified'
              ? Lock
              : AlertTriangle;

  return (
    <span
      style={{ width: size, height: size }}
      className={`inline-flex items-center justify-center rounded-[var(--radius-card)] border shrink-0 select-none ${toneClass} ${className}`}
      aria-hidden="true"
    >
      <Icon size={iconSize} strokeWidth={1.75} aria-hidden="true" />
    </span>
  );
};
