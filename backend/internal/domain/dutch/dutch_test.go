package dutch

import (
	"fmt"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestDutchClockFloorClampingAndSkew(t *testing.T) {
	t0 := time.Date(2026, 6, 15, 5, 0, 0, 0, time.UTC)

	// After 5 ticks of 2s (10s elapsed): 90000 - 5*5000 = 65000 >= floor 60000
	mid := ComputePrice(ClockParams{
		StartPricePaise:        90000,
		StepPaise:              5000,
		IntervalSec:            2,
		StartedAt:              t0,
		Now:                    t0.Add(10 * time.Second),
		SpeciesFloorPricePaise: 60000,
		FloorEnforcement:       EnforcementBlock,
	})
	if mid.CurrentPricePaise != 65000 || mid.ReachedFloor {
		t.Fatalf("expected 65000 and !ReachedFloor, got %+v", mid)
	}

	// After 100s elapsed under BLOCK: clamps cleanly at species floor 60000
	clamped := ComputePrice(ClockParams{
		StartPricePaise:        90000,
		StepPaise:              5000,
		IntervalSec:            2,
		StartedAt:              t0,
		Now:                    t0.Add(100 * time.Second),
		SpeciesFloorPricePaise: 60000,
		FloorEnforcement:       EnforcementBlock,
	})
	if clamped.CurrentPricePaise != 60000 || !clamped.ReachedFloor {
		t.Fatalf("expected floor clamp 60000, got %+v", clamped)
	}

	// Clock skew (now before startedAt): never exceeds startPricePaise
	skew := ComputePrice(ClockParams{
		StartPricePaise:        90000,
		StepPaise:              5000,
		IntervalSec:            2,
		StartedAt:              t0,
		Now:                    t0.Add(-15 * time.Second),
		SpeciesFloorPricePaise: 60000,
		FloorEnforcement:       EnforcementBlock,
	})
	if skew.CurrentPricePaise != 90000 || skew.ElapsedTicks != 0 {
		t.Fatalf("clock skew must return startPricePaise, got %+v", skew)
	}
}

func TestConcurrentDutchStopsExactlyOneWinnerTwoFloors(t *testing.T) {
	coord := NewFloorStopCoordinator()
	t0 := time.Date(2026, 6, 15, 5, 0, 0, 0, time.UTC)
	coord.Start("FLR-A", "LOT-A", ClockParams{
		StartPricePaise: 90000, StepPaise: 1000, IntervalSec: 2,
		StartedAt: t0, SpeciesFloorPricePaise: 60000, FloorEnforcement: EnforcementBlock,
	})
	coord.Start("FLR-B", "LOT-B", ClockParams{
		StartPricePaise: 80000, StepPaise: 2000, IntervalSec: 2,
		StartedAt: t0, SpeciesFloorPricePaise: 50000, FloorEnforcement: EnforcementBlock,
	})

	var winsA, winsB atomic.Int32
	var wg sync.WaitGroup
	for i := 0; i < 10; i++ {
		buyer := fmt.Sprintf("BUY-%02d", i)
		wg.Add(2)
		go func() {
			defer wg.Done()
			if win, err := coord.TryStop("FLR-A", "LOT-A", buyer, t0.Add(4*time.Second)); err == nil {
				if win.ServerComputedPricePaise != 88000 {
					t.Errorf("FLR-A unexpected price %d", win.ServerComputedPricePaise)
				}
				winsA.Add(1)
			}
		}()
		go func() {
			defer wg.Done()
			if win, err := coord.TryStop("FLR-B", "LOT-B", buyer, t0.Add(6*time.Second)); err == nil {
				if win.ServerComputedPricePaise != 74000 {
					t.Errorf("FLR-B unexpected price %d", win.ServerComputedPricePaise)
				}
				winsB.Add(1)
			}
		}()
	}
	wg.Wait()

	if winsA.Load() != 1 || winsB.Load() != 1 {
		t.Fatalf("expected exactly 1 winner per floor, got FLR-A=%d FLR-B=%d", winsA.Load(), winsB.Load())
	}
}
