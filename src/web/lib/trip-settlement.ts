export interface TripExpenseInput {
  readonly netAuctionProceedsPaise: bigint;
  readonly dieselRupees: number;
  readonly iceRupees: number;
  readonly harbourFeesRupees: number;
  readonly provisionsRupees: number;
  readonly boatSharePct: number;
  readonly crewCount: number;
}

export interface TripSettlementBreakdown {
  readonly netAuctionProceedsPaise: bigint;
  readonly totalExpensesPaise: bigint;
  readonly distributablePaise: bigint;
  readonly boatSharePct: number;
  readonly crewPoolPct: number;
  readonly boatOwnerNetPaise: bigint;
  readonly crewPoolPaise: bigint;
  readonly perCrewSharePaise: bigint;
  readonly roundingRemainderPaise: bigint;
  readonly isLossTrip: boolean;
}

function rupeesToSafePaise(value: number): bigint {
  if (!Number.isFinite(value) || value <= 0) return 0n;
  return BigInt(Math.round(value * 100));
}

/**
 * Pure exact-paise boat trip settlement & crew share ("Panku") calculator.
 * Deducts trip expenses (diesel, ice, harbour berth/ice fees, crew provisions)
 * from the statutory 95% fisherman net proceeds, then splits distributable net
 * between the boat share and the active crew pool with zero rounding loss.
 */
export function computeTripCrewSettlement(input: TripExpenseInput): TripSettlementBreakdown {
  const proceeds = input.netAuctionProceedsPaise > 0n ? input.netAuctionProceedsPaise : 0n;
  const totalExpensesPaise =
    rupeesToSafePaise(input.dieselRupees) +
    rupeesToSafePaise(input.iceRupees) +
    rupeesToSafePaise(input.harbourFeesRupees) +
    rupeesToSafePaise(input.provisionsRupees);

  const boatSharePct = Math.max(0, Math.min(100, Math.round(input.boatSharePct)));
  const crewPoolPct = 100 - boatSharePct;
  const crewCount = Math.max(1, Math.min(60, Math.round(input.crewCount) || 1));

  if (proceeds <= totalExpensesPaise) {
    return {
      netAuctionProceedsPaise: proceeds,
      totalExpensesPaise,
      distributablePaise: proceeds - totalExpensesPaise,
      boatSharePct,
      crewPoolPct,
      boatOwnerNetPaise: 0n,
      crewPoolPaise: 0n,
      perCrewSharePaise: 0n,
      roundingRemainderPaise: 0n,
      isLossTrip: proceeds < totalExpensesPaise,
    };
  }

  const distributablePaise = proceeds - totalExpensesPaise;
  const baseBoatOwnerNetPaise = (distributablePaise * BigInt(boatSharePct)) / 100n;
  const crewPoolPaise = distributablePaise - baseBoatOwnerNetPaise;
  const perCrewSharePaise = crewPoolPaise / BigInt(crewCount);
  const roundingRemainderPaise = crewPoolPaise - perCrewSharePaise * BigInt(crewCount);
  const boatOwnerNetPaise = baseBoatOwnerNetPaise + roundingRemainderPaise;

  return {
    netAuctionProceedsPaise: proceeds,
    totalExpensesPaise,
    distributablePaise,
    boatSharePct,
    crewPoolPct,
    boatOwnerNetPaise,
    crewPoolPaise,
    perCrewSharePaise,
    roundingRemainderPaise,
    isLossTrip: false,
  };
}

function formatRupees(paise: bigint): string {
  const negative = paise < 0n;
  const abs = negative ? -paise : paise;
  const whole = abs / 100n;
  const frac = (abs % 100n).toString().padStart(2, '0');
  return `${negative ? '-' : ''}₹${whole.toLocaleString('en-IN')}.${frac}`;
}

export function buildCrewWhatsAppSlipText(params: {
  readonly harbourName: string;
  readonly vesselName: string;
  readonly fishermanName: string;
  readonly crewCount: number;
  readonly breakdown: TripSettlementBreakdown;
  readonly locale: 'en' | 'ml';
}): string {
  const { harbourName, vesselName, fishermanName, crewCount, breakdown, locale } = params;
  if (locale === 'ml') {
    return [
      `*${harbourName} — ട്രിപ്പ് പങ്കുവീതം (Trip Panku Slip)*`,
      `ബോട്ട്: *${vesselName}* (${fishermanName})`,
      `────────────────────`,
      `ലേല അറ്റതുക (95%): ${formatRupees(breakdown.netAuctionProceedsPaise)}`,
      `ട്രിപ്പ് ചെലവുകൾ (ഡീസൽ/ഐസ്/ഫീസ്): -${formatRupees(breakdown.totalExpensesPaise)}`,
      `പങ്കുവെക്കാനുള്ള തുക: *${formatRupees(breakdown.distributablePaise)}*`,
      `────────────────────`,
      `ബോട്ട് വിഹിതം (${breakdown.boatSharePct}%): ${formatRupees(breakdown.boatOwnerNetPaise)}`,
      `തൊഴിലാളി വിഹിതം (${breakdown.crewPoolPct}% · ${crewCount} പേർ): ${formatRupees(breakdown.crewPoolPaise)}`,
      `*ഒരാൾക്കുള്ള പങ്ക്: ${formatRupees(breakdown.perCrewSharePaise)}*`,
    ].join('\n');
  }

  return [
    `*${harbourName} — Boat Trip & Crew Share (Panku)*`,
    `Vessel: *${vesselName}* (${fishermanName})`,
    `────────────────────`,
    `95% Net Auction Proceeds: ${formatRupees(breakdown.netAuctionProceedsPaise)}`,
    `Trip Expenses (Diesel/Ice/Fees): -${formatRupees(breakdown.totalExpensesPaise)}`,
    `Distributable Net: *${formatRupees(breakdown.distributablePaise)}*`,
    `────────────────────`,
    `Boat Share (${breakdown.boatSharePct}%): ${formatRupees(breakdown.boatOwnerNetPaise)}`,
    `Crew Pool (${breakdown.crewPoolPct}% · ${crewCount} crew): ${formatRupees(breakdown.crewPoolPaise)}`,
    `*Per Crewman Share: ${formatRupees(breakdown.perCrewSharePaise)}*`,
  ].join('\n');
}

export function buildFisherVoiceSummaryScript(params: {
  readonly locale: 'en' | 'ml';
  readonly grossPaise: bigint;
  readonly netPayablePaise: bigint;
  readonly bonusEscrowPaise: bigint;
  readonly perCrewSharePaise?: bigint | undefined;
}): { readonly text: string; readonly speechLang: 'en-IN' | 'ml-IN' } {
  const gross = formatRupees(params.grossPaise);
  const net = formatRupees(params.netPayablePaise);
  const bonus = formatRupees(params.bonusEscrowPaise);

  if (params.locale === 'ml') {
    const crewNote =
      params.perCrewSharePaise && params.perCrewSharePaise > 0n
        ? ` ചെലവുകൾ കഴിഞ്ഞ് ഒരാൾക്കുള്ള തൊഴിലാളി വിഹിതം ${formatRupees(params.perCrewSharePaise)} ആണ്.`
        : '';
    return {
      speechLang: 'ml-IN',
      text: `ഇന്നത്തെ ആകെ മീൻ ലേലത്തുക ${gross} ആണ്. അഞ്ച് ശതമാനം നിയമാനുസൃത കമ്മീഷൻ കഴിഞ്ഞ് നിങ്ങൾക്ക് ലഭിക്കുന്ന അറ്റതുക ${net} ആണ്. വാർഷിക ബോണസ് എസ്ക്രോ ബാലൻസ് ${bonus} ആണ്.${crewNote}`,
    };
  }

  const crewNote =
    params.perCrewSharePaise && params.perCrewSharePaise > 0n
      ? ` After trip expenses, each crew member receives ${formatRupees(params.perCrewSharePaise)}.`
      : '';
  return {
    speechLang: 'en-IN',
    text: `Total catch sale value is ${gross}. After 5 percent statutory commission, your net payout is ${net}. Annual bonus escrow balance is ${bonus}.${crewNote}`,
  };
}
