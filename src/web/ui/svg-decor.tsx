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
      <circle cx="20" cy="10.25" r="2.25" stroke="white" strokeWidth="2" />
      <path d="M20 12.75V28.25" stroke="white" strokeWidth="2.25" strokeLinecap="round" />
      <path d="M14.75 16.5H25.25" stroke="white" strokeWidth="2" strokeLinecap="round" />
      <path
        d="M11.5 22C12.3 26.2 15.7 28.5 20 28.5C24.3 28.5 27.7 26.2 28.5 22"
        stroke="white"
        strokeWidth="2.25"
        strokeLinecap="round"
      />
      <path d="M10.25 23.4L11.5 20.8L13.75 22.3" stroke="white" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M29.75 23.4L28.5 20.8L26.25 22.3" stroke="white" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" />
      <path
        d="M11.5 32C14.2 30.6 17 30.6 20 32C23 33.4 25.8 33.4 28.5 32"
        stroke="var(--hero-accent)"
        strokeWidth="2.1"
        strokeLinecap="round"
      />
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
