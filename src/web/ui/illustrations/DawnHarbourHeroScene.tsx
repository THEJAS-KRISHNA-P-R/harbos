import React from 'react';
import { Gavel, Landmark, Scale, ShieldCheck } from 'lucide-react';

export const DawnHarbourHeroScene: React.FC<{ className?: string }> = ({
  className = '',
}) => (
  <div
    data-testid="hero-scene"
    aria-hidden="true"
    className={`w-full max-w-[340px] rounded-[var(--radius-card)] bg-[var(--bg-surface)] border border-[var(--border-hair)] shadow-[var(--shadow-subtle)] px-4 py-3 flex items-center justify-between gap-2 select-none ${className}`}
  >
    {[
      { icon: Scale, label: 'Weigh' },
      { icon: ShieldCheck, label: 'Inspect' },
      { icon: Gavel, label: 'Auction' },
      { icon: Landmark, label: 'Settle' },
    ].map(({ icon: Icon, label }) => (
      <div key={label} className="flex flex-col items-center gap-1.5 flex-1 min-w-0">
        <span className="w-9 h-9 rounded-full bg-[var(--brand-soft)] text-[var(--brand)] inline-flex items-center justify-center">
          <Icon className="w-4 h-4" strokeWidth={1.8} />
        </span>
        <span className="text-[11px] font-semibold text-[var(--text-secondary)]">
          {label}
        </span>
      </div>
    ))}
  </div>
);
