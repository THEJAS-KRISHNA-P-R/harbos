import React from 'react';
import {
  Gavel,
  Landmark,
  ReceiptText,
  Scale,
  ShieldCheck,
  Ship,
  Thermometer,
} from 'lucide-react';
import type { WorkspaceId } from '@shared/contracts/rbac.ts';

export const WorkspaceHeaderIllustration: React.FC<{
  workspace: WorkspaceId;
  size?: number;
  className?: string;
}> = ({ workspace, size = 44, className = '' }) => {
  const iconSize = Math.max(18, Math.round(size * 0.48));
  const Icon =
    workspace === 'weighing'
      ? Scale
      : workspace === 'pit'
        ? Gavel
        : workspace === 'inspector'
          ? Thermometer
          : workspace === 'buyer'
            ? ReceiptText
            : workspace === 'fisher'
              ? Ship
              : workspace === 'harbour'
                ? Landmark
                : ShieldCheck;

  return (
    <span
      style={{ width: size, height: size }}
      className={`inline-flex items-center justify-center rounded-[var(--radius-panel)] bg-[var(--brand-soft)] text-[var(--brand)] border border-[var(--navy-200)] shrink-0 select-none ${className}`}
      aria-hidden="true"
    >
      <Icon size={iconSize} strokeWidth={1.75} aria-hidden="true" />
    </span>
  );
};
