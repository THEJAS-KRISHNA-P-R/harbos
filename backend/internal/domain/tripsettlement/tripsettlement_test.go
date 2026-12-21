package tripsettlement

import (
	"math"
	"testing"
)

func TestComputeExactConservationAndRemainderToBoatOwner(t *testing.T) {
	res, err := Compute(Input{
		NetProceedsPaise: 10000,
		DieselPaise:      0,
		IcePaise:         0,
		HarbourFeesPaise: 0,
		ProvisionsPaise:  0,
		BoatSharePct:     39,
		CrewCount:        3,
	})
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if res.CrewPoolPaise != 6100 {
		t.Fatalf("expected crewPool=6100, got %d", res.CrewPoolPaise)
	}
	if res.PerCrewSharePaise != 2033 {
		t.Fatalf("expected perCrew=2033, got %d", res.PerCrewSharePaise)
	}
	if res.CrewRemainderPaise != 1 {
		t.Fatalf("expected crewRemainder=1, got %d", res.CrewRemainderPaise)
	}
	if res.BoatOwnerNetPaise != 3901 {
		t.Fatalf("expected boatOwnerNet=3901 (base 3900 + remainder 1), got %d", res.BoatOwnerNetPaise)
	}
	sum := res.TotalExpensesPaise + res.BoatOwnerNetPaise + res.PerCrewSharePaise*int64(3)
	if sum != 10000 {
		t.Fatalf("conservation violated: sum=%d != 10000", sum)
	}
}

func TestComputeValidationErrors(t *testing.T) {
	cases := []struct {
		name string
		in   Input
	}{
		{"negative_proceeds", Input{NetProceedsPaise: -1, BoatSharePct: 50, CrewCount: 2}},
		{"negative_diesel", Input{NetProceedsPaise: 1000, DieselPaise: -1, BoatSharePct: 50, CrewCount: 2}},
		{"negative_ice", Input{NetProceedsPaise: 1000, IcePaise: -1, BoatSharePct: 50, CrewCount: 2}},
		{"negative_harbour_fees", Input{NetProceedsPaise: 1000, HarbourFeesPaise: -1, BoatSharePct: 50, CrewCount: 2}},
		{"negative_provisions", Input{NetProceedsPaise: 1000, ProvisionsPaise: -1, BoatSharePct: 50, CrewCount: 2}},
		{"expenses_exceed_proceeds", Input{NetProceedsPaise: 1000, DieselPaise: 600, IcePaise: 500, BoatSharePct: 50, CrewCount: 2}},
		{"boat_pct_negative", Input{NetProceedsPaise: 1000, BoatSharePct: -1, CrewCount: 2}},
		{"boat_pct_over_100", Input{NetProceedsPaise: 1000, BoatSharePct: 101, CrewCount: 2}},
		{"crew_zero", Input{NetProceedsPaise: 1000, BoatSharePct: 50, CrewCount: 0}},
		{"crew_negative", Input{NetProceedsPaise: 1000, BoatSharePct: 50, CrewCount: -3}},
		{"crew_over_60", Input{NetProceedsPaise: 1000, BoatSharePct: 50, CrewCount: 61}},
		{"expenses_overflow", Input{NetProceedsPaise: math.MaxInt64, DieselPaise: math.MaxInt64, IcePaise: 1, BoatSharePct: 50, CrewCount: 2}},
		{"expenses_overflow_3", Input{NetProceedsPaise: math.MaxInt64, DieselPaise: math.MaxInt64 - 1, IcePaise: 1, HarbourFeesPaise: 1, BoatSharePct: 50, CrewCount: 2}},
		{"expenses_overflow_4", Input{NetProceedsPaise: math.MaxInt64, DieselPaise: math.MaxInt64 - 2, IcePaise: 1, HarbourFeesPaise: 1, ProvisionsPaise: 1, BoatSharePct: 50, CrewCount: 2}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := Compute(tc.in); err == nil {
				t.Fatalf("expected error for %s, got nil", tc.name)
			}
		})
	}
}

func TestComputeBoundaryValues(t *testing.T) {
	// Zero distributable when expenses == proceeds
	res, err := Compute(Input{
		NetProceedsPaise: 5000, DieselPaise: 2000, IcePaise: 1000, HarbourFeesPaise: 1000, ProvisionsPaise: 1000,
		BoatSharePct: 40, CrewCount: 60,
	})
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if res.DistributablePaise != 0 || res.BoatOwnerNetPaise != 0 || res.PerCrewSharePaise != 0 || res.CrewRemainderPaise != 0 {
		t.Fatalf("expected all zero shares, got %+v", res)
	}

	// 0% boat share with max crew and large proceeds (near MaxInt64)
	res2, err := Compute(Input{
		NetProceedsPaise: math.MaxInt64, BoatSharePct: 0, CrewCount: 60,
	})
	if err != nil {
		t.Fatalf("large proceeds error: %v", err)
	}
	if res2.BoatOwnerNetPaise != res2.CrewRemainderPaise {
		t.Fatalf("expected boat owner net to equal crew remainder when pct=0, got %+v", res2)
	}
	if res2.BoatOwnerNetPaise+res2.PerCrewSharePaise*60 != math.MaxInt64 {
		t.Fatalf("conservation failed at MaxInt64")
	}

	// 100% boat share
	res3, err := Compute(Input{NetProceedsPaise: 99999, BoatSharePct: 100, CrewCount: 7})
	if err != nil {
		t.Fatalf("100%% boat share error: %v", err)
	}
	if res3.BoatOwnerNetPaise != 99999 || res3.CrewPoolPaise != 0 || res3.PerCrewSharePaise != 0 || res3.CrewRemainderPaise != 0 {
		t.Fatalf("unexpected 100%% boat share result: %+v", res3)
	}
}

func FuzzComputeConservation(f *testing.F) {
	f.Add(int64(100001), int64(1000), int64(500), int64(200), int64(100), 40, 7)
	f.Add(int64(1), int64(0), int64(0), int64(0), int64(0), 0, 60)
	f.Add(int64(9999999999), int64(123), int64(456), int64(789), int64(11), 33, 13)
	f.Fuzz(func(t *testing.T, proceeds, diesel, ice, fees, prov int64, pct, crew int) {
		res, err := Compute(Input{
			NetProceedsPaise: proceeds, DieselPaise: diesel, IcePaise: ice,
			HarbourFeesPaise: fees, ProvisionsPaise: prov, BoatSharePct: pct, CrewCount: crew,
		})
		if err != nil {
			return
		}
		if res.BoatOwnerNetPaise < 0 || res.PerCrewSharePaise < 0 || res.CrewRemainderPaise < 0 {
			t.Fatalf("negative share produced: %+v", res)
		}
		if res.CrewRemainderPaise >= int64(crew) {
			t.Fatalf("remainder %d >= crewCount %d", res.CrewRemainderPaise, crew)
		}
		if res.TotalExpensesPaise+res.BoatOwnerNetPaise+res.PerCrewSharePaise*int64(crew) != proceeds {
			t.Fatalf("conservation violated: %+v != %d", res, proceeds)
		}
	})
}
