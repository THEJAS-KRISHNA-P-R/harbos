package money

import (
	"math"
	"testing"
)

func TestAllocateLargestRemainderRejectsNegativeAndOverflowWeights(t *testing.T) {
	if _, err := AllocateLargestRemainder(1000, [4]int64{-1, 5001, 2500, 2500}); err == nil {
		t.Fatal("expected error for negative weight")
	}
	if _, err := AllocateLargestRemainder(1000, [4]int64{math.MaxInt64, 1, 1, 1}); err == nil {
		t.Fatal("expected error for overflowing weight sum")
	}
	if _, err := AllocateLargestRemainder(1000, [4]int64{2500, 2500, 2500, 2499}); err == nil {
		t.Fatal("expected error when weights do not sum to 10000")
	}
}

func TestComputeWeightAndBpsOverflowGuards(t *testing.T) {
	if _, err := ComputeWeightAmountPaise(math.MaxInt64, 2000); err == nil {
		t.Fatal("expected overflow error on ComputeWeightAmountPaise")
	}
	if _, err := ApplyBpsRoundHalfUp(math.MaxInt64, 20000); err == nil {
		t.Fatal("expected overflow error on ApplyBpsRoundHalfUp")
	}
}

func FuzzComputeSaleSettlementConservation(f *testing.F) {
	f.Add(int64(100001), int64(500), int64(2000), int64(2000), int64(4000), int64(2000), uint8(0), uint8(0))
	f.Add(int64(1), int64(500), int64(2500), int64(2500), int64(2500), int64(2500), uint8(1), uint8(1))
	f.Add(int64(987654321), int64(375), int64(1500), int64(3000), int64(3500), int64(2000), uint8(2), uint8(4))

	modes := []CommercialMode{ModeFixedSaaSOnly, ModeInstitutionalTechShare, ModeHybrid}
	auctionModes := []AuctionMode{
		AuctionPhysicalShout, AuctionDutchClock, AuctionHybridRemote,
		AuctionCoopProcurement, AuctionHMSDirectTakeover,
	}

	f.Fuzz(func(t *testing.T, hammer, commBps, w0, w1, w2, w3 int64, modeIdx, auctIdx uint8) {
		if hammer <= 0 || hammer > 1_000_000_000_000 {
			return
		}
		if commBps < 0 || commBps > 500 {
			return
		}
		// Normalize arbitrary weights to sum exactly to 10000
		a := w0 & 0x7fff
		b := w1 & 0x7fff
		c := w2 & 0x7fff
		d := w3 & 0x7fff
		tot := a + b + c + d
		if tot == 0 {
			a, b, c, d = 2500, 2500, 2500, 2500
		} else {
			a = (a * 10000) / tot
			b = (b * 10000) / tot
			c = (c * 10000) / tot
			d = 10000 - (a + b + c)
			if d < 0 {
				return
			}
		}
		mode := modes[int(modeIdx)%len(modes)]
		am := auctionModes[int(auctIdx)%len(auctionModes)]
		pol := CommissionPolicy{
			CommissionBps:             commBps,
			AuctioneerShareBps:        a,
			HMSShareBps:               b,
			FisherBonusShareBps:       c,
			CoopShareBps:              d,
			CommercialMode:            mode,
			InstitutionalTechShareBps: 2000,
			BuyerFeeBps:               100,
			GSTRateBps:                1800,
			LegalSignoffRef:           "GO-FUZZ-2026",
			LegalSignoffDate:          "2026-04-01",
		}
		bd, err := ComputeSaleSettlement(hammer, pol, am)
		if err != nil {
			t.Fatalf("unexpected settlement error for hammer=%d pol=%+v mode=%s: %v", hammer, pol, am, err)
		}
		sum := bd.FishermanNetPaise + bd.BonusEscrowPaise + bd.AuctioneerGrossPaise +
			bd.HMSNetPaise + bd.CoopNetPaise + bd.HarbourOSRevenuePaise + bd.GSTOnBuyerFeePaise
		if sum != bd.BuyerPayablePaise {
			t.Fatalf("conservation broken: sum=%d != buyerPayable=%d (bd=%+v)", sum, bd.BuyerPayablePaise, bd)
		}
		if bd.AuctioneerGrossPaise+bd.HMSGrossPaise+bd.BonusEscrowPaise+bd.CoopGrossPaise != bd.TotalCommissionPaise {
			t.Fatalf("commission pillar sum != totalCommission: %+v", bd)
		}
	})
}
