import React from 'react';
import {
  Anchor,
  Compass,
  Fish,
  Gavel,
  Landmark,
  ReceiptText,
  Scale,
  ShieldCheck,
  Ship,
  Thermometer,
} from 'lucide-react';

export interface CustomIconProps extends React.SVGProps<SVGSVGElement> {
  size?: number | undefined;
}

const iconClasses = (className: string) => `shrink-0 ${className}`.trim();

/**
 * Unified crisp Lucide icon adapters preserving HarbourOS domain symbol exports.
 * Consistent 1.75px optical stroke weight across all navigation rails, cards, and modals.
 */

export const HarbourCrestIcon: React.FC<CustomIconProps> = ({
  size = 18,
  className = '',
  ...rest
}) => (
  <Anchor size={size} strokeWidth={1.75} className={iconClasses(className)} aria-hidden="true" {...rest} />
);

export const DockScaleIcon: React.FC<CustomIconProps> = ({
  size = 18,
  className = '',
  ...rest
}) => (
  <Scale size={size} strokeWidth={1.75} className={iconClasses(className)} aria-hidden="true" {...rest} />
);

export const AuctionGavelBellIcon: React.FC<CustomIconProps> = ({
  size = 18,
  className = '',
  ...rest
}) => (
  <Gavel size={size} strokeWidth={1.75} className={iconClasses(className)} aria-hidden="true" {...rest} />
);

export const BuyerCrateEscrowIcon: React.FC<CustomIconProps> = ({
  size = 18,
  className = '',
  ...rest
}) => (
  <ReceiptText size={size} strokeWidth={1.75} className={iconClasses(className)} aria-hidden="true" {...rest} />
);

export const FisherVesselPassbookIcon: React.FC<CustomIconProps> = ({
  size = 18,
  className = '',
  ...rest
}) => (
  <Ship size={size} strokeWidth={1.75} className={iconClasses(className)} aria-hidden="true" {...rest} />
);

export const ThermometerFishGradeIcon: React.FC<CustomIconProps> = ({
  size = 18,
  className = '',
  ...rest
}) => (
  <Thermometer size={size} strokeWidth={1.75} className={iconClasses(className)} aria-hidden="true" {...rest} />
);

export const HarbourLedgerVaultIcon: React.FC<CustomIconProps> = ({
  size = 18,
  className = '',
  ...rest
}) => (
  <Landmark size={size} strokeWidth={1.75} className={iconClasses(className)} aria-hidden="true" {...rest} />
);

export const StatutorySealIcon: React.FC<CustomIconProps> = ({
  size = 18,
  className = '',
  ...rest
}) => (
  <ShieldCheck size={size} strokeWidth={1.75} className={iconClasses(className)} aria-hidden="true" {...rest} />
);

export const PelagicFishIcon: React.FC<CustomIconProps> = ({
  size = 18,
  className = '',
  ...rest
}) => (
  <Fish size={size} strokeWidth={1.75} className={iconClasses(className)} aria-hidden="true" {...rest} />
);

export const TrawlerVesselIcon: React.FC<CustomIconProps> = ({
  size = 18,
  className = '',
  ...rest
}) => (
  <Compass size={size} strokeWidth={1.75} className={iconClasses(className)} aria-hidden="true" {...rest} />
);
