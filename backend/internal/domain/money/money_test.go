package money

import "testing"

func TestAct16GoldenParityWithTypeScript(t *testing.T) {
	modeA := CommissionPolicy{
		CommissionBps:       500,
		AuctioneerShareBps:  2000,
		HMSShareBps:         2000,
		FisherBonusShareBps: 4000,
		CoopShareBps:        2000,
		CommercialMode:      ModeFixedSaaSOnly,
	}

	s1, err := ComputeSaleSettlement(7200003, modeA, AuctionPhysicalShout)
	if err != nil {
		t.Fatalf("Mode A failed: %v", err)
	}
	if s1.TotalCommissionPaise != 360000 || s1.FishermanNetPaise != 6840003 ||
		s1.BonusEscrowPaise != 144000 || s1.AuctioneerGrossPaise != 72000 ||
		s1.HMSNetPaise != 72000 || s1.CoopNetPaise != 72000 || s1.BuyerPayablePaise != 7200003 {
		t.Fatalf("Mode A golden parity mismatch: %+v", s1)
	}

	modeC := modeA
	modeC.CommercialMode = ModeHybrid
	modeC.BuyerFeeBps = 100
	modeC.GSTRateBps = 1800
	modeC.InstitutionalTechShareBps = 2000
	modeC.LegalSignoffRef = "SIG-1"
	modeC.LegalSignoffDate = "2026-01-01"

	s2, err := ComputeSaleSettlement(7200003, modeC, AuctionHybridRemote)
	if err != nil {
		t.Fatalf("Mode C failed: %v", err)
	}
	if s2.HMSNetPaise != 57600 || s2.CoopNetPaise != 57600 ||
		s2.HarbourOSInstitutionalSharePaise != 28800 || s2.BuyerFeePaise != 72000 ||
		s2.GSTOnBuyerFeePaise != 12960 || s2.HarbourOSRevenuePaise != 100800 ||
		s2.BuyerPayablePaise != 7284963 {
		t.Fatalf("Mode C golden parity mismatch: %+v", s2)
	}

	// Statutory cap > 500 bps must fail
	badCap := modeA
	badCap.CommissionBps = 501
	if _, err := ComputeSaleSettlement(100000, badCap, AuctionPhysicalShout); err == nil {
		t.Fatalf("expected > 500 bps cap breach error")
	}

	// Mode C without legal sign-off must fail
	noSignoff := modeC
	noSignoff.LegalSignoffRef = ""
	if _, err := ComputeSaleSettlement(100000, noSignoff, AuctionHybridRemote); err == nil {
		t.Fatalf("expected missing legal signoff error")
	}

	// Largest remainder conservation across odd paise values
	for hammer := int64(1); hammer <= 500; hammer++ {
		got, err := ComputeSaleSettlement(hammer, modeA, AuctionPhysicalShout)
		if err != nil {
			t.Fatalf("hammer=%d failed: %v", hammer, err)
		}
		if got.FishermanNetPaise+got.BonusEscrowPaise+got.AuctioneerNetPaise+got.HMSNetPaise+got.CoopNetPaise != hammer {
			t.Fatalf("conservation failed for hammer=%d: %+v", hammer, got)
		}
	}
}
