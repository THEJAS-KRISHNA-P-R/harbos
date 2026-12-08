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
  const glyphSize = Math.max(14, Math.round(size * 0.52));
  const radius = Math.max(8, Math.round(size * 0.3));
  return (
    <span
      role="img"
      aria-label={title}
      style={{ width: size, height: size, borderRadius: radius }}
      className={`inline-flex items-center justify-center shrink-0 select-none bg-gradient-to-br from-[var(--accent-bright)] to-[var(--navy-900)] text-white shadow-[var(--shadow-cta)] ${className}`}
    >
      <Anchor size={glyphSize} strokeWidth={2.25} aria-hidden="true" />
    </span>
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
