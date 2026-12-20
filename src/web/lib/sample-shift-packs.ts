import { apiRequest, type BootstrapData } from './api.ts';
import type { WorkspaceId } from '@shared/contracts/rbac.ts';

export type ShiftUseCaseId = 'landing' | 'cold-chain' | 'settlement';

export interface ShiftUseCaseDefinition {
  readonly id: ShiftUseCaseId;
  readonly title: string;
  readonly roleBadge: string;
  readonly summary: string;
  readonly outcome: string;
  readonly cue: 'navy' | 'amber' | 'aqua';
  readonly recommendedWorkspace: WorkspaceId;
  readonly ctaLabel: string;
}

export const SHIFT_USE_CASES: ReadonlyArray<ShiftUseCaseDefinition> = [
  {
    id: 'landing',
    title: 'Morning Boat Landing',
    roleBadge: 'Weighmaster & Pit',
    summary: '2 vessels, 4 coastal species, 2 buyers, auctioneer licence & 2 catch lots.',
    outcome: 'Ready to weigh more catch, inspect pending crates, or start bidding.',
    cue: 'navy',
    recommendedWorkspace: 'weighing',
    ctaLabel: 'Load Morning Shift',
  },
  {
    id: 'cold-chain',
    title: 'Cold-Chain QC Check',
    roleBadge: 'Quality Inspector',
    summary: 'Adds 1.4°C export shrimp (safe) alongside a warm 4.8°C mackerel lot (alert).',
    outcome: 'Compare Cobalt Export Pass vs Crimson Risk Hold side by side.',
    cue: 'amber',
    recommendedWorkspace: 'inspector',
    ctaLabel: 'Load QC Scenario',
  },
  {
    id: 'settlement',
    title: 'Full Auction & 95/5 Payout',
    roleBadge: 'Auction · Buyer · Fisher',
    summary: 'Runs a split-box Silver Pomfret sale and credits Fisher 95% + 2% Bonus.',
    outcome: 'Populates Auction Pit, Buyer Dues, Gate Pass, and Fisher Passbook.',
    cue: 'aqua',
    recommendedWorkspace: 'pit',
    ctaLabel: 'Run Full Sale Demo',
  },
];

interface SeedFishermanSpec {
  fullName: string;
  phoneE164: string;
  welfareBoardNo: string;
}

interface SeedVesselSpec {
  vesselNameEn: string;
  vesselNameMl: string;
  registrationNo: string;
  ownerPhoneE164: string;
  hasActiveSocietyLoan: boolean;
}

interface SeedSpeciesSpec {
  code: string;
  nameEn: string;
  nameMl: string;
  scientificName: string;
  floorPricePaisePerKg: string;
  exportEligible: boolean;
}

interface SeedBuyerSpec {
  buyerName: string;
  paddleNo: number;
  escrowBalancePaise: string;
  approvedCreditPaise: string;
}

export interface PlannedShiftEntities {
  fishermen: ReadonlyArray<SeedFishermanSpec>;
  vessels: ReadonlyArray<SeedVesselSpec>;
  species: ReadonlyArray<SeedSpeciesSpec>;
  buyers: ReadonlyArray<SeedBuyerSpec>;
  needLicence: boolean;
}

const SAMPLE_FISHERMEN: ReadonlyArray<SeedFishermanSpec> = [
  { fullName: 'Babu Joseph', phoneE164: '+919847110021', welfareBoardNo: 'KFWB-UC-101' },
  { fullName: 'Antony Xavier', phoneE164: '+919847110022', welfareBoardNo: 'KFWB-UC-102' },
];

const SAMPLE_VESSELS: ReadonlyArray<SeedVesselSpec> = [
  {
    vesselNameEn: 'St. Antony Star',
    vesselNameMl: 'സെന്റ് ആന്റണി സ്റ്റാർ',
    registrationNo: 'IND-KL-07-UC-101',
    ownerPhoneE164: '+919847110021',
    hasActiveSocietyLoan: false,
  },
  {
    vesselNameEn: 'Sea Queen II',
    vesselNameMl: 'സീ ക്വീൻ II',
    registrationNo: 'IND-KL-07-UC-102',
    ownerPhoneE164: '+919847110022',
    hasActiveSocietyLoan: true,
  },
];

const SAMPLE_SPECIES: ReadonlyArray<SeedSpeciesSpec> = [
  {
    code: 'AVOLI',
    nameEn: 'Silver Pomfret',
    nameMl: 'ആവോലി (Avoli)',
    scientificName: 'Pampus argenteus',
    floorPricePaisePerKg: '72000',
    exportEligible: true,
  },
  {
    code: 'NEYMEEN',
    nameEn: 'Seer Fish',
    nameMl: 'നെയ്മീൻ (Neymeen)',
    scientificName: 'Scomberomorus commerson',
    floorPricePaisePerKg: '68000',
    exportEligible: true,
  },
  {
    code: 'NARAN',
    nameEn: 'White Prawn',
    nameMl: 'നാരൻ ചെമ്മീൻ (Naran)',
    scientificName: 'Penaeus indicus',
    floorPricePaisePerKg: '52000',
    exportEligible: true,
  },
  {
    code: 'AYALA',
    nameEn: 'Indian Mackerel',
    nameMl: 'അയല (Ayala)',
    scientificName: 'Rastrelliger kanagurta',
    floorPricePaisePerKg: '18000',
    exportEligible: false,
  },
];

const SAMPLE_BUYERS: ReadonlyArray<SeedBuyerSpec> = [
  {
    buyerName: 'Cochin Bay Marine Exports',
    paddleNo: 101,
    escrowBalancePaise: '50000000',
    approvedCreditPaise: '25000000',
  },
  {
    buyerName: 'Malabar Cold Storage',
    paddleNo: 102,
    escrowBalancePaise: '30000000',
    approvedCreditPaise: '15000000',
  },
];

export function planUseCaseMasterdata(data: BootstrapData): PlannedShiftEntities {
  const existingPhones = new Set(data.fishermen.map((f) => f.phone_e164));
  const existingWelfare = new Set(data.fishermen.map((f) => f.welfare_board_no.toUpperCase()));
  const existingRegs = new Set(data.vessels.map((v) => v.registration_no.toUpperCase()));
  const existingSpecies = new Set(data.species.map((s) => s.code.toUpperCase()));
  const existingPaddles = new Set(data.buyers.map((b) => b.paddle_no));
  const hasActiveLicence = data.licences.some((l) => l.status === 'ACTIVE');

  return {
    fishermen: SAMPLE_FISHERMEN.filter(
      (f) => !existingPhones.has(f.phoneE164) && !existingWelfare.has(f.welfareBoardNo.toUpperCase())
    ),
    vessels: SAMPLE_VESSELS.filter((v) => !existingRegs.has(v.registrationNo.toUpperCase())),
    species: SAMPLE_SPECIES.filter((s) => !existingSpecies.has(s.code.toUpperCase())),
    buyers: SAMPLE_BUYERS.filter((b) => !existingPaddles.has(b.paddleNo)),
    needLicence: !hasActiveLicence,
  };
}

export async function runShiftUseCasePack(params: {
  packId: ShiftUseCaseId;
  data: BootstrapData;
  token: string;
}): Promise<{ title: string; summary: string; targetWorkspace: WorkspaceId }> {
  const { packId, data, token } = params;
  const plan = planUseCaseMasterdata(data);

  const phoneToFishermanId = new Map<string, string>(
    data.fishermen.map((f) => [f.phone_e164, f.fisherman_id])
  );
  const codeToSpecies = new Map<string, { id: string; floorPaise: string }>(
    data.species.map((s) => [
      s.code.toUpperCase(),
      { id: s.species_id, floorPaise: s.floor_price_paise_per_kg },
    ])
  );
  const buyerIds: string[] = data.buyers.map((b) => b.buyer_id);
  let activeLicenceId = data.licences.find((l) => l.status === 'ACTIVE')?.licence_id ?? '';

  await Promise.all([
    Promise.all(
      plan.fishermen.map(async (f) => {
        const res = await apiRequest<{ fishermanId: string }>('/api/v1/masterdata/fishermen', {
          method: 'POST',
          token,
          body: f,
        });
        phoneToFishermanId.set(f.phoneE164, res.fishermanId);
      })
    ),
    Promise.all(
      plan.species.map(async (sp) => {
        const res = await apiRequest<{ speciesId: string }>('/api/v1/masterdata/species', {
          method: 'POST',
          token,
          body: sp,
        });
        codeToSpecies.set(sp.code.toUpperCase(), {
          id: res.speciesId,
          floorPaise: sp.floorPricePaisePerKg,
        });
      })
    ),
    Promise.all(
      plan.buyers.map(async (b) => {
        const res = await apiRequest<{ buyerId: string }>('/api/v1/masterdata/buyers', {
          method: 'POST',
          token,
          body: b,
        });
        buyerIds.push(res.buyerId);
      })
    ),
    plan.needLicence
      ? (async () => {
          const todayIso = new Date().toISOString().slice(0, 10);
          const nextYearIso = new Date(Date.now() + 360 * 86_400_000).toISOString().slice(0, 10);
          const res = await apiRequest<{ licenceId: string }>('/api/v1/masterdata/licences', {
            method: 'POST',
            token,
            body: {
              auctioneerName: 'Rajan Nair',
              licenceNo: `KL-AUC-${Date.now().toString().slice(-5)}`,
              status: 'ACTIVE',
              validFrom: todayIso,
              validUntil: nextYearIso,
            },
          });
          activeLicenceId = res.licenceId;
        })()
      : Promise.resolve(),
  ]);

  const primaryFishermanId =
    phoneToFishermanId.values().next().value ?? data.fishermen[0]?.fisherman_id;

  const regToVesselId = new Map<string, string>(
    data.vessels.map((v) => [v.registration_no.toUpperCase(), v.vessel_id])
  );
  await Promise.all(
    plan.vessels.map(async (v) => {
      const ownerId = phoneToFishermanId.get(v.ownerPhoneE164) ?? primaryFishermanId;
      if (!ownerId) return;
      const res = await apiRequest<{ vesselId: string }>('/api/v1/masterdata/vessels', {
        method: 'POST',
        token,
        body: {
          registrationNo: v.registrationNo,
          vesselNameEn: v.vesselNameEn,
          vesselNameMl: v.vesselNameMl,
          ownerFishermanId: ownerId,
          hasActiveSocietyLoan: v.hasActiveSocietyLoan,
        },
      });
      regToVesselId.set(v.registrationNo.toUpperCase(), res.vesselId);
    })
  );

  const freeVesselId =
    data.vessels.find((v) => !v.has_active_society_loan)?.vessel_id ??
    regToVesselId.get('IND-KL-07-UC-101') ??
    regToVesselId.values().next().value;
  const pomfret = codeToSpecies.get('AVOLI') ?? codeToSpecies.values().next().value;
  const seer = codeToSpecies.get('NEYMEEN') ?? pomfret;
  const prawn = codeToSpecies.get('NARAN') ?? pomfret;
  const mackerel = codeToSpecies.get('AYALA') ?? pomfret;

  if (!freeVesselId || !pomfret) {
    return {
      title: 'Harbour setup ready',
      summary: 'Fleet, species, and wholesale buyers registered.',
      targetWorkspace: 'harbour',
    };
  }

  if (packId === 'landing') {
    await apiRequest('/api/v1/lots', {
      method: 'POST',
      token,
      body: {
        vesselId: freeVesselId,
        speciesId: pomfret.id,
        totalBoxes: 6,
        netGrams: '150000',
        coreTempC: 1.6,
        weightSource: 'BLE_SCALE',
      },
    });
    const seerLot = await apiRequest<{ lotId: string }>('/api/v1/lots', {
      method: 'POST',
      token,
      body: {
        vesselId: freeVesselId,
        speciesId: (seer ?? pomfret).id,
        totalBoxes: 4,
        netGrams: '100000',
        coreTempC: 1.9,
        weightSource: 'BLE_SCALE',
      },
    });
    await apiRequest(`/api/v1/lots/${seerLot.lotId}/inspect`, {
      method: 'POST',
      token,
      body: {
        grade: 'A_EXPORT',
        coreTempC: 1.9,
        notes: 'Bright clear eyes, firm flesh, cold-chain safe.',
      },
    });
    return {
      title: 'Morning Coastal Shift Loaded',
      summary:
        'Added boats, 4 coastal species, buyers & 2 fresh lots (1 waiting QC, 1 cleared for Pit).',
      targetWorkspace: 'weighing',
    };
  }

  if (packId === 'cold-chain') {
    const safeLot = await apiRequest<{ lotId: string }>('/api/v1/lots', {
      method: 'POST',
      token,
      body: {
        vesselId: freeVesselId,
        speciesId: (prawn ?? pomfret).id,
        totalBoxes: 4,
        netGrams: '80000',
        coreTempC: 1.4,
        weightSource: 'BLE_SCALE',
      },
    });
    await apiRequest(`/api/v1/lots/${safeLot.lotId}/inspect`, {
      method: 'POST',
      token,
      body: {
        grade: 'A_EXPORT',
        coreTempC: 1.4,
        notes: 'Iced export prawns at 1.4°C — Export Grade A cleared.',
      },
    });
    await apiRequest('/api/v1/lots', {
      method: 'POST',
      token,
      body: {
        vesselId: freeVesselId,
        speciesId: (mackerel ?? pomfret).id,
        totalBoxes: 5,
        netGrams: '110000',
        coreTempC: 4.8,
        weightSource: 'BLE_SCALE',
      },
    });
    return {
      title: 'Cold-Chain QC Scenario Loaded',
      summary:
        '1.4°C Export Shrimp cleared in Cobalt; 4.8°C Mackerel lot waiting in Amber for hold review.',
      targetWorkspace: 'inspector',
    };
  }

  // 'settlement': create floor, weigh 6 boxes, pass QC, and allocate 4 boxes
  let floorId = '';
  let floorFencingToken = 0;
  try {
    const floorState = await apiRequest<{
      fencingToken?: number;
      floors?: ReadonlyArray<{ floorId: string }>;
    }>('/api/v1/auction/floor', { method: 'GET', token });
    floorId = floorState.floors?.[0]?.floorId ?? '';
    floorFencingToken = Number(floorState.fencingToken) || 0;
  } catch {
    floorId = '';
  }
  if (!floorId) {
    try {
      const createdFloor = await apiRequest<{ floorId: string }>('/api/v1/auction/floors', {
        method: 'POST',
        token,
        body: { floorCode: 'WHARF-1', nameEn: 'Main Auction Pit' },
      });
      floorId = createdFloor.floorId;
    } catch {
      floorId = '';
    }
  }

  const pomfretLot = await apiRequest<{ lotId: string }>('/api/v1/lots', {
    method: 'POST',
    token,
    body: {
      vesselId: freeVesselId,
      speciesId: pomfret.id,
      totalBoxes: 6,
      netGrams: '150000',
      coreTempC: 1.5,
      weightSource: 'BLE_SCALE',
    },
  });
  await apiRequest(`/api/v1/lots/${pomfretLot.lotId}/inspect`, {
    method: 'POST',
    token,
    body: {
      grade: 'A_EXPORT',
      coreTempC: 1.5,
      notes: 'Prime morning landing certified for export auction.',
    },
  });

  if (activeLicenceId && buyerIds[0]) {
    if (!(floorFencingToken > 0)) {
      const refreshedFloor = await apiRequest<{ fencingToken?: number }>(
        `/api/v1/auction/floor${floorId ? `?floorId=${encodeURIComponent(floorId)}` : ''}`,
        { method: 'GET', token }
      );
      floorFencingToken = Number(refreshedFloor.fencingToken) || 0;
    }
    if (!Number.isInteger(floorFencingToken) || floorFencingToken <= 0) {
      throw new Error('Unable to acquire an active auction session fencingToken before allocating.');
    }
    const pricePaiseNum = Number(BigInt(pomfret.floorPaise || '72000') + 6000n);
    const idem = `uc-settle-${pomfretLot.lotId}-${Date.now()}`;
    await apiRequest(`/api/v1/lots/${pomfretLot.lotId}/allocate`, {
      method: 'POST',
      token,
      idempotencyKey: idem,
      body: {
        ...(floorId ? { floorId } : {}),
        auctionMode: 'PHYSICAL_SHOUT',
        auctioneerLicenceId: activeLicenceId,
        buyerId: buyerIds[0],
        boxesAllocated: 4,
        pricePerKgPaise: pricePaiseNum,
        fencingToken: floorFencingToken,
        idempotencyKey: idem,
      },
    });
  }

  return {
    title: 'Full Shift & 95/5 Settlement Live',
    summary:
      'Sold 4 boxes of Silver Pomfret (2 boxes still open on Pit) and credited Fisher 95% Net + 2% Bonus.',
    targetWorkspace: 'pit',
  };
}
