package money

import (
	"errors"
	"fmt"
	"math/big"
	"sort"
)

const (
	BpsDenominator = int64(10_000)
	GramsPerKg     = int64(1_000)
)

type CommercialMode string

const (
	ModeFixedSaaSOnly          CommercialMode = "FIXED_SAAS_ONLY"
	ModeInstitutionalTechShare CommercialMode = "INSTITUTIONAL_TECH_SHARE"
	ModeHybrid                 CommercialMode = "HYBRID"
)

type AuctionMode string

const (
	AuctionPhysicalShout     AuctionMode = "PHYSICAL_SHOUT"
	AuctionDutchClock        AuctionMode = "DUTCH_CLOCK"
	AuctionHybridRemote      AuctionMode = "HYBRID_REMOTE"
	AuctionCoopProcurement   AuctionMode = "COOP_PROCUREMENT"
	AuctionHMSDirectTakeover AuctionMode = "HMS_DIRECT_TAKEOVER"
)

type CommissionPolicy struct {
	CommissionBps             int64 // <= 500 under Kerala Act 16 of 2021 s.16
	AuctioneerShareBps        int64 // e.g., 2000 (20%)
	HMSShareBps               int64 // e.g., 2000 (20%)
	FisherBonusShareBps       int64 // e.g., 4000 (40% harbour) / 3000 (30% market)
	CoopShareBps              int64 // e.g., 2000 (20% harbour) / 3000 (30% market)
	CommercialMode            CommercialMode
	InstitutionalTechShareBps int64 // default 2000 when 0
	BuyerFeeBps               int64 // default 100 in HYBRID when <= 0
	GSTRateBps                int64 // default 1800 in HYBRID when <= 0
	LegalSignoffRef           string
	LegalSignoffDate          string
}

type SettlementBreakdown struct {
	HammerPaise                      int64
	TotalCommissionPaise             int64
	FishermanNetPaise                int64
	BonusEscrowPaise                 int64
	AuctioneerGrossPaise             int64
	HMSGrossPaise                    int64
	CoopGrossPaise                   int64
	AuctioneerNetPaise               int64
	HMSNetPaise                      int64
	CoopNetPaise                     int64
	HarbourOSInstitutionalSharePaise int64
	BuyerFeePaise                    int64
	GSTOnBuyerFeePaise               int64
	HarbourOSRevenuePaise            int64
	BuyerPayablePaise                int64
}

// ComputeWeightAmountPaise computes (grams * pricePerKgPaise + 500) / 1000 using big.Int
// to eliminate any 64-bit multiplication overflow on large catches.
func ComputeWeightAmountPaise(grams, pricePerKgPaise int64) (int64, error) {
	if grams < 0 {
		return 0, errors.New("grams must be non-negative")
	}
	if pricePerKgPaise < 0 {
		return 0, errors.New("pricePerKgPaise must be non-negative")
	}
	num := new(big.Int).Mul(big.NewInt(grams), big.NewInt(pricePerKgPaise))
	num.Add(num, big.NewInt(500))
	q := new(big.Int).Quo(num, big.NewInt(GramsPerKg))
	if !q.IsInt64() {
		return 0, errors.New("weight amount overflows int64 paise")
	}
	return q.Int64(), nil
}

// ApplyBpsRoundHalfUp computes (amountPaise * bps + 5000) / 10000 using exact big.Int math.
func ApplyBpsRoundHalfUp(amountPaise, bps int64) (int64, error) {
	if amountPaise < 0 {
		return 0, errors.New("amountPaise must be non-negative")
	}
	if bps < 0 {
		return 0, fmt.Errorf("invalid bps: %d", bps)
	}
	num := new(big.Int).Mul(big.NewInt(amountPaise), big.NewInt(bps))
	num.Add(num, big.NewInt(5_000))
	q := new(big.Int).Quo(num, big.NewInt(BpsDenominator))
	if !q.IsInt64() {
		return 0, errors.New("bps result overflows int64 paise")
	}
	return q.Int64(), nil
}

// AllocateLargestRemainder distributes totalAmountPaise deterministically across 4 statutory pillars.
// Tie-break order: 0: Auctioneer, 1: HMS/Market society, 2: Fisher bonus/Welfare fund, 3: Co-op/LSGI.
func AllocateLargestRemainder(totalAmountPaise int64, weightsBps [4]int64) ([4]int64, error) {
	var zero [4]int64
	if totalAmountPaise < 0 {
		return zero, errors.New("totalAmountPaise must be non-negative")
	}
	sumBpsBig := new(big.Int)
	for _, w := range weightsBps {
		if w < 0 {
			return zero, errors.New("statutory split weight cannot be negative")
		}
		sumBpsBig.Add(sumBpsBig, big.NewInt(w))
	}
	if sumBpsBig.Cmp(big.NewInt(BpsDenominator)) != 0 {
		return zero, fmt.Errorf("statutory split weights must sum to 10,000 bps; got %s", sumBpsBig.String())
	}

	type remItem struct {
		index int
		rem   *big.Int
	}

	var floors [4]int64
	remainders := make([]remItem, 0, 4)
	var allocated int64
	denom := big.NewInt(BpsDenominator)

	for idx := 0; idx < 4; idx++ {
		num := new(big.Int).Mul(big.NewInt(totalAmountPaise), big.NewInt(weightsBps[idx]))
		q, r := new(big.Int).QuoRem(num, denom, new(big.Int))
		if !q.IsInt64() {
			return zero, errors.New("allocated share overflows int64 paise")
		}
		qi := q.Int64()
		floors[idx] = qi
		if qi > totalAmountPaise-allocated {
			return zero, errors.New("allocated shares exceed totalAmountPaise")
		}
		allocated += qi
		remainders = append(remainders, remItem{index: idx, rem: r})
	}

	leftover := totalAmountPaise - allocated
	sort.Slice(remainders, func(i, j int) bool {
		cmp := remainders[i].rem.Cmp(remainders[j].rem)
		if cmp != 0 {
			return cmp > 0
		}
		return remainders[i].index < remainders[j].index
	})

	for i := 0; leftover > 0 && i < len(remainders); i++ {
		floors[remainders[i].index]++
		leftover--
	}

	return floors, nil
}

// ComputeSaleSettlement executes Kerala Act 16 of 2021 settlement math in exact integer paise.
func ComputeSaleSettlement(hammerPaise int64, policy CommissionPolicy, auctionMode AuctionMode) (SettlementBreakdown, error) {
	if hammerPaise <= 0 {
		return SettlementBreakdown{}, errors.New("hammerPaise must be > 0")
	}
	if policy.CommissionBps < 0 || policy.CommissionBps > 500 {
		return SettlementBreakdown{}, fmt.Errorf("statutory cap breach (Kerala Act 16 of 2021 s.16(1)): commissionBps=%d exceeds 500 bps", policy.CommissionBps)
	}
	if policy.CommercialMode == "" {
		policy.CommercialMode = ModeFixedSaaSOnly
	}
	if policy.CommercialMode != ModeFixedSaaSOnly && (policy.LegalSignoffRef == "" || policy.LegalSignoffDate == "") {
		return SettlementBreakdown{}, fmt.Errorf("commercial mode %s requires LegalSignoffRef and LegalSignoffDate", policy.CommercialMode)
	}
	if auctionMode == "" {
		auctionMode = AuctionPhysicalShout
	}

	// Section 19(2) COOP_PROCUREMENT at basic price has 0 auction commission.
	if auctionMode == AuctionCoopProcurement {
		return SettlementBreakdown{
			HammerPaise:       hammerPaise,
			FishermanNetPaise: hammerPaise,
			BuyerPayablePaise: hammerPaise,
		}, nil
	}

	// Section 10 proviso HMS_DIRECT_TAKEOVER shifts auctioneer share to HMS.
	weights := [4]int64{
		policy.AuctioneerShareBps,
		policy.HMSShareBps,
		policy.FisherBonusShareBps,
		policy.CoopShareBps,
	}
	if auctionMode == AuctionHMSDirectTakeover {
		weights = [4]int64{
			0,
			policy.HMSShareBps + policy.AuctioneerShareBps,
			policy.FisherBonusShareBps,
			policy.CoopShareBps,
		}
	}

	totalCommission, err := ApplyBpsRoundHalfUp(hammerPaise, policy.CommissionBps)
	if err != nil {
		return SettlementBreakdown{}, err
	}
	fishermanNet := hammerPaise - totalCommission

	shares, err := AllocateLargestRemainder(totalCommission, weights)
	if err != nil {
		return SettlementBreakdown{}, err
	}
	auctioneerGross, hmsGross, bonusEscrow, coopGross := shares[0], shares[1], shares[2], shares[3]

	hmsNet := hmsGross
	coopNet := coopGross
	var instShare int64

	if policy.CommercialMode == ModeInstitutionalTechShare || policy.CommercialMode == ModeHybrid {
		techBps := policy.InstitutionalTechShareBps
		if techBps == 0 {
			techBps = 2000
		}
		hmsCut, err := ApplyBpsRoundHalfUp(hmsGross, techBps)
		if err != nil {
			return SettlementBreakdown{}, err
		}
		coopCut, err := ApplyBpsRoundHalfUp(coopGross, techBps)
		if err != nil {
			return SettlementBreakdown{}, err
		}
		hmsNet = hmsGross - hmsCut
		coopNet = coopGross - coopCut
		instShare = hmsCut + coopCut
	}

	var buyerFee, gstOnBuyerFee int64
	if policy.CommercialMode == ModeHybrid {
		buyerFeeBps := policy.BuyerFeeBps
		if buyerFeeBps <= 0 {
			buyerFeeBps = 100
		}
		gstRateBps := policy.GSTRateBps
		if gstRateBps <= 0 {
			gstRateBps = 1800
		}
		buyerFee, err = ApplyBpsRoundHalfUp(hammerPaise, buyerFeeBps)
		if err != nil {
			return SettlementBreakdown{}, err
		}
		gstOnBuyerFee, err = ApplyBpsRoundHalfUp(buyerFee, gstRateBps)
		if err != nil {
			return SettlementBreakdown{}, err
		}
	}

	harbourRevenue := instShare + buyerFee
	buyerPayable := hammerPaise + buyerFee + gstOnBuyerFee

	conservedSum := fishermanNet + bonusEscrow + auctioneerGross + hmsNet + coopNet + harbourRevenue + gstOnBuyerFee
	if conservedSum != buyerPayable {
		return SettlementBreakdown{}, fmt.Errorf("conservation law violated: sum=%d != buyerPayable=%d", conservedSum, buyerPayable)
	}

	return SettlementBreakdown{
		HammerPaise:                      hammerPaise,
		TotalCommissionPaise:             totalCommission,
		FishermanNetPaise:                fishermanNet,
		BonusEscrowPaise:                 bonusEscrow,
		AuctioneerGrossPaise:             auctioneerGross,
		HMSGrossPaise:                    hmsGross,
		CoopGrossPaise:                   coopGross,
		AuctioneerNetPaise:               auctioneerGross,
		HMSNetPaise:                      hmsNet,
		CoopNetPaise:                     coopNet,
		HarbourOSInstitutionalSharePaise: instShare,
		BuyerFeePaise:                    buyerFee,
		GSTOnBuyerFeePaise:               gstOnBuyerFee,
		HarbourOSRevenuePaise:            harbourRevenue,
		BuyerPayablePaise:                buyerPayable,
	}, nil
}
