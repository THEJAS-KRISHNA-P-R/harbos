package dutch

import (
	"errors"
	"sync"
	"time"
)

type FloorEnforcement string

const (
	EnforcementWarn  FloorEnforcement = "WARN"
	EnforcementBlock FloorEnforcement = "BLOCK"
)

type ClockParams struct {
	StartPricePaise         int64
	StepPaise               int64
	IntervalSec             int
	StartedAt               time.Time
	Now                     time.Time
	SpeciesFloorPricePaise  int64
	ExplicitDutchFloorPaise int64
	FloorEnforcement        FloorEnforcement
}

type ClockComputation struct {
	CurrentPricePaise   int64
	EffectiveFloorPaise int64
	ElapsedTicks        int64
	ReachedFloor        bool
	NextTickInMs        int64
}

// ComputePrice computes the authoritative server-clock Dutch descending price.
// Ignores any client-reported price and clamps at the statutory §19 floor when enforcement == BLOCK.
func ComputePrice(p ClockParams) ClockComputation {
	safeIntervalSec := p.IntervalSec
	if safeIntervalSec < 1 {
		safeIntervalSec = 3
	}
	if safeIntervalSec > 60 {
		safeIntervalSec = 60
	}
	intervalMs := int64(safeIntervalSec) * 1000

	safeStep := p.StepPaise
	if safeStep <= 0 {
		safeStep = 1000
	}
	safeStart := p.StartPricePaise
	if safeStart <= 0 {
		safeStart = 1000
	}

	effectiveFloor := int64(100)
	if p.FloorEnforcement == EnforcementBlock && p.SpeciesFloorPricePaise > effectiveFloor {
		effectiveFloor = p.SpeciesFloorPricePaise
	}
	if p.ExplicitDutchFloorPaise > effectiveFloor {
		effectiveFloor = p.ExplicitDutchFloorPaise
	}
	if effectiveFloor > safeStart {
		effectiveFloor = safeStart
	}

	if p.StartedAt.IsZero() || !p.Now.After(p.StartedAt) {
		return ClockComputation{
			CurrentPricePaise:   safeStart,
			EffectiveFloorPaise: effectiveFloor,
			ElapsedTicks:        0,
			ReachedFloor:        safeStart <= effectiveFloor,
			NextTickInMs:        intervalMs,
		}
	}

	elapsedMs := p.Now.Sub(p.StartedAt).Milliseconds()
	elapsedTicks := elapsedMs / intervalMs
	drop := elapsedTicks * safeStep
	var rawPrice int64
	if safeStart > drop {
		rawPrice = safeStart - drop
	}
	reachedFloor := rawPrice <= effectiveFloor
	currentPrice := rawPrice
	if reachedFloor {
		currentPrice = effectiveFloor
	}
	var nextTick int64
	if !reachedFloor {
		nextTick = intervalMs - (elapsedMs % intervalMs)
	}
	return ClockComputation{
		CurrentPricePaise:   currentPrice,
		EffectiveFloorPaise: effectiveFloor,
		ElapsedTicks:        elapsedTicks,
		ReachedFloor:        reachedFloor,
		NextTickInMs:        nextTick,
	}
}

var (
	ErrClockNotRunning = errors.New("dutch clock is not running on this floor")
	ErrAlreadyStopped  = errors.New("dutch clock already stopped by another buyer")
	ErrWrongLot        = errors.New("stop request does not match floor active lot")
)

type StopWin struct {
	FloorID                 string
	LotID                   string
	WinnerBuyerID           string
	ServerComputedPricePaise int64
	StoppedAt               time.Time
}

// FloorStopCoordinator guarantees atomic single-winner Dutch clock stops per floor
// (supplementing PostgreSQL SELECT ... FOR UPDATE row locking).
type FloorStopCoordinator struct {
	mu     sync.Mutex
	floors map[string]*floorClockState
}

type floorClockState struct {
	lotID   string
	params  ClockParams
	stopped bool
	winner  *StopWin
}

func NewFloorStopCoordinator() *FloorStopCoordinator {
	return &FloorStopCoordinator{floors: make(map[string]*floorClockState)}
}

func (c *FloorStopCoordinator) Start(floorID, lotID string, p ClockParams) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.floors[floorID] = &floorClockState{
		lotID:   lotID,
		params:  p,
		stopped: false,
	}
}

// TryStop atomically awards the lot to the first valid buyer stop at serverNow,
// ignoring any client-supplied price.
func (c *FloorStopCoordinator) TryStop(floorID, lotID, buyerID string, serverNow time.Time) (StopWin, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	st, ok := c.floors[floorID]
	if !ok {
		return StopWin{}, ErrClockNotRunning
	}
	if st.lotID != lotID {
		return StopWin{}, ErrWrongLot
	}
	if st.stopped {
		return StopWin{}, ErrAlreadyStopped
	}
	p := st.params
	p.Now = serverNow
	comp := ComputePrice(p)
	win := StopWin{
		FloorID:                  floorID,
		LotID:                    lotID,
		WinnerBuyerID:            buyerID,
		ServerComputedPricePaise: comp.CurrentPricePaise,
		StoppedAt:                serverNow.UTC(),
	}
	st.stopped = true
	st.winner = &win
	return win, nil
}
