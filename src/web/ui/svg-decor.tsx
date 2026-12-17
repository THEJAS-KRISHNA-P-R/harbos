import React from 'react';
import {
  Anchor,
  Gavel,
  Landmark,
  Link2,
  Scale,
  Thermometer,
} from 'lucide-react';

export interface SvgDecorProps {
  size?: number;
  className?: string;
  title?: string;
}

/**
 * Precision rounded brand mark & domain icon medallions built strictly on
 * CSS design tokens and uniform Lucide vector strokes.
 */

export const MaritimeCrestSvgEmblem: React.FC<SvgDecorProps> = ({
  size = 36,
  className = '',
  title = 'HarbourOS Maritime Statutory Crest',
}) => {
  const gradId = React.useId();
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 40 40"
      width={size}
      height={size}
      fill="none"
      role="img"
      aria-label={title}
      className={`shrink-0 select-none ${className}`}
    >
      <defs>
        <linearGradient id={gradId} x1="4" y1="2" x2="36" y2="38" gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor="var(--accent-bright)" />
          <stop offset="1" stopColor="var(--navy-900)" />
        </linearGradient>
      </defs>
      <rect width="40" height="40" rx="10" fill={`url(#${gradId})`} />
      <rect x="0.75" y="0.75" width="38.5" height="38.5" rx="9.25" stroke="white" strokeOpacity="0.2" strokeWidth="1.5" />
      <path d="M20 9.5V29" stroke="white" strokeWidth="2.2" strokeLinecap="round" />
      <path d="M12.5 15H27.5" stroke="white" strokeWidth="2.1" strokeLinecap="round" />
      <circle cx="20" cy="9" r="2.2" fill="white" />
      <path d="M9.5 21L12.5 15.2L15.5 21H9.5Z" fill="white" fillOpacity="0.92" />
      <path d="M24.5 21L27.5 15.2L30.5 21H24.5Z" fill="white" fillOpacity="0.92" />
      <path d="M10.5 24.5C13 28.5 16.3 30.3 20 30.3C23.7 30.3 27 28.5 29.5 24.5" stroke="var(--hero-accent)" strokeWidth="2.4" strokeLinecap="round" />
    </svg>
  );
};

const DomainMedallion: React.FC<{
  size: number;
  className: string;
  title: string;
  icon: React.ReactNode;
}> = ({ size, className, title, icon }) => {
  const radius = Math.max(10, Math.round(size * 0.28));
  return (
    <span
      role="img"
      aria-label={title}
      style={{ width: size, height: size, borderRadius: radius }}
      className={`inline-flex items-center justify-center shrink-0 select-none bg-[var(--brand-soft)] text-[var(--brand)] border border-[var(--navy-200)] ${className}`}
    >
      {icon}
    </span>
  );
};

export const HarbourQuayDawnSvgDecor: React.FC<SvgDecorProps> = ({
  size = 44,
  className = '',
  title = 'Harbour Administration & Statutory Governance',
}) => (
  <DomainMedallion
    size={size}
    className={className}
    title={title}
    icon={<Landmark size={Math.round(size * 0.48)} strokeWidth={1.75} aria-hidden="true" />}
  />
);

export const DocksideWeighingScaleSvgDecor: React.FC<SvgDecorProps> = ({
  size = 44,
  className = '',
  title = 'Dockside Integer-Gram Scale & QR Tagging',
}) => (
  <DomainMedallion
    size={size}
    className={className}
    title={title}
    icon={<Scale size={Math.round(size * 0.48)} strokeWidth={1.75} aria-hidden="true" />}
  />
);

export const AuctionPitAmphitheatreSvgDecor: React.FC<SvgDecorProps> = ({
  size = 44,
  className = '',
  title = 'Auction Pit Floor & Split-Lot Clearing',
}) => (
  <DomainMedallion
    size={size}
    className={className}
    title={title}
    icon={<Gavel size={Math.round(size * 0.48)} strokeWidth={1.75} aria-hidden="true" />}
  />
);

export const StatutoryLedgerWaterfallSvgDecor: React.FC<SvgDecorProps> = ({
  size = 44,
  className = '',
  title = 'Cryptographic SHA-256 Statutory Ledger',
}) => (
  <DomainMedallion
    size={size}
    className={className}
    title={title}
    icon={<Link2 size={Math.round(size * 0.48)} strokeWidth={1.75} aria-hidden="true" />}
  />
);

export const ColdChainInspectorSvgDecor: React.FC<SvgDecorProps> = ({
  size = 44,
  className = '',
  title = 'Section 21 Cold-Chain Temperature Inspection',
}) => (
  <DomainMedallion
    size={size}
    className={className}
    title={title}
    icon={<Thermometer size={Math.round(size * 0.48)} strokeWidth={1.75} aria-hidden="true" />}
  />
);
