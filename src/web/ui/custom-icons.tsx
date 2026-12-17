import React from 'react';
import {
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
  <svg
    viewBox="0 0 24 24"
    width={size}
    height={size}
    fill="none"
    stroke="currentColor"
    strokeWidth={1.75}
    strokeLinecap="round"
    strokeLinejoin="round"
    className={iconClasses(className)}
    aria-hidden="true"
    {...rest}
  >
    <circle cx="12" cy="5" r="1.5" />
    <path d="M12 6.5V19" />
    <path d="M6.5 9.5H17.5" />
    <path d="M4.5 14L6.5 9.5L8.5 14H4.5Z" />
    <path d="M15.5 14L17.5 9.5L19.5 14H15.5Z" />
    <path d="M6 16.5C7.6 18.8 9.7 20 12 20C14.3 20 16.4 18.8 18 16.5" />
  </svg>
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
