package tripsettlement

import (
	"errors"
	"math"
	"math/big"
)

// Input captures integer-paise boat trip settlement ("Panku") parameters.
type Input struct {
	NetProceedsPaise int64
	DieselPaise      int64
	IcePaise         int64
	HarbourFeesPaise int64
	ProvisionsPaise  int64
	BoatSharePct     int
	CrewCount        int
}

// Result captures exact, conserved integer-paise trip settlement shares.
// Conservation invariant:
//   TotalExpensesPaise + BoatOwnerNetPaise + (PerCrewSharePaise * CrewCount) == NetProceedsPaise
// Remainder paise from floor(crewPool / crewCount) are credited to BoatOwnerNetPaise
// (and reported in CrewRemainderPaise).
type Result struct {
	TotalExpensesPaise int64
	DistributablePaise int64
	BoatOwnerNetPaise  int64
	CrewPoolPaise      int64
	PerCrewSharePaise  int64
	CrewRemainderPaise int64
}

func addCheckedInt64(a, b int64) (int64, error) {
	if b > 0 && a > math.MaxInt64-b {
		return 0, errors.New("integer overflow while summing paise amounts")
	}
	if b < 0 && a < math.MinInt64-b {
		return 0, errors.New("integer underflow while summing paise amounts")
	}
	return a + b, nil
}

// Compute calculates exact boat owner and crew shares using math/big to prevent overflow.
func Compute(in Input) (Result, error) {
	if in.NetProceedsPaise < 0 {
		return Result{}, errors.New("netProceedsPaise must be non-negative")
	}
	if in.DieselPaise < 0 || in.IcePaise < 0 || in.HarbourFeesPaise < 0 || in.ProvisionsPaise < 0 {
		return Result{}, errors.New("trip expenses must be non-negative")
	}
	if in.BoatSharePct < 0 || in.BoatSharePct > 100 {
		return Result{}, errors.New("boatSharePct must be between 0 and 100")
	}
	if in.CrewCount <= 0 || in.CrewCount > 60 {
		return Result{}, errors.New("crewCount must be between 1 and 60")
	}

	totalExp, err := addCheckedInt64(in.DieselPaise, in.IcePaise)
	if err != nil {
		return Result{}, err
	}
	totalExp, err = addCheckedInt64(totalExp, in.HarbourFeesPaise)
	if err != nil {
		return Result{}, err
	}
	totalExp, err = addCheckedInt64(totalExp, in.ProvisionsPaise)
	if err != nil {
		return Result{}, err
	}
	if totalExp > in.NetProceedsPaise {
		return Result{}, errors.New("total expenses exceed net proceeds")
	}

	distributable := in.NetProceedsPaise - totalExp
	num := new(big.Int).Mul(big.NewInt(distributable), big.NewInt(int64(in.BoatSharePct)))
	boatBaseBig := new(big.Int).Quo(num, big.NewInt(100))
	if !boatBaseBig.IsInt64() {
		return Result{}, errors.New("boatOwnerNetPaise overflows int64")
	}
	boatBase := boatBaseBig.Int64()
	crewPool := distributable - boatBase

	perCrewBig, remBig := new(big.Int).QuoRem(big.NewInt(crewPool), big.NewInt(int64(in.CrewCount)), new(big.Int))
	perCrew := perCrewBig.Int64()
	remainder := remBig.Int64()

	// Conservation: remainder paise go to the boat owner's net.
	boatOwnerNet, err := addCheckedInt64(boatBase, remainder)
	if err != nil {
		return Result{}, err
	}

	return Result{
		TotalExpensesPaise: totalExp,
		DistributablePaise: distributable,
		BoatOwnerNetPaise:  boatOwnerNet,
		CrewPoolPaise:      crewPool,
		PerCrewSharePaise:  perCrew,
		CrewRemainderPaise: remainder,
	}, nil
}
