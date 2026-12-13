package businessday

import (
	"fmt"
	"time"
)

const (
	DefaultTimezone    = "Asia/Kolkata"
	MaxReportRangeDays = 92
	dateLayout         = "2006-01-02"
)

var istLocation = mustLoadIST()

func mustLoadIST() *time.Location {
	loc, err := time.LoadLocation(DefaultTimezone)
	if err != nil {
		// Fixed +05:30 fallback if host lacks tzdata (India does not observe DST).
		return time.FixedZone("IST", 5*3600+30*60)
	}
	return loc
}

// LoadLocation resolves an IANA timezone name, defaulting to Asia/Kolkata.
func LoadLocation(tzName string) (*time.Location, error) {
	if tzName == "" || tzName == DefaultTimezone {
		return istLocation, nil
	}
	return time.LoadLocation(tzName)
}

// For returns the canonical YYYY-MM-DD harbour business day for instant t in tz.
// Defaults to Asia/Kolkata when tz is nil.
func For(t time.Time, tz *time.Location) string {
	if tz == nil {
		tz = istLocation
	}
	return t.In(tz).Format(dateLayout)
}

// Compact returns YYYYMMDD in tz (used for payout batch codes and lot codes).
func Compact(t time.Time, tz *time.Location) string {
	if tz == nil {
		tz = istLocation
	}
	return t.In(tz).Format("20060102")
}

// BoundsUTC converts a local YYYY-MM-DD business date in tz to exact UTC [start, end] instants.
func BoundsUTC(ymd string, tz *time.Location) (startUTC, endUTC time.Time, err error) {
	if tz == nil {
		tz = istLocation
	}
	localStart, err := time.ParseInLocation(dateLayout, ymd, tz)
	if err != nil {
		return time.Time{}, time.Time{}, fmt.Errorf("invalid YYYY-MM-DD business date %q: %w", ymd, err)
	}
	nextLocal := localStart.AddDate(0, 0, 1)
	return localStart.UTC(), nextLocal.UTC().Add(-time.Millisecond), nil
}

type ReportRange struct {
	FromDate string
	ToDate   string
	FromUTC  time.Time
	ToUTC    time.Time
	SpanDays int
	Timezone string
}

// ResolveReportRange enforces business-date report boundaries with max span <= 92 days.
func ResolveReportRange(fromYMD, toYMD string, tz *time.Location, now time.Time) (ReportRange, error) {
	if tz == nil {
		tz = istLocation
	}
	today := For(now, tz)
	if toYMD == "" {
		toYMD = today
	}
	toLocal, err := time.ParseInLocation(dateLayout, toYMD, tz)
	if err != nil {
		return ReportRange{}, fmt.Errorf("invalid to date %q: %w", toYMD, err)
	}
	if fromYMD == "" {
		fromYMD = toLocal.AddDate(0, 0, -30).Format(dateLayout)
	}
	fromLocal, err := time.ParseInLocation(dateLayout, fromYMD, tz)
	if err != nil {
		return ReportRange{}, fmt.Errorf("invalid from date %q: %w", fromYMD, err)
	}
	if fromLocal.After(toLocal) {
		return ReportRange{}, fmt.Errorf("report date range is inverted: from (%s) > to (%s)", fromYMD, toYMD)
	}
	spanDays := int(toLocal.Sub(fromLocal)/(24*time.Hour)) + 1
	if spanDays > MaxReportRangeDays {
		return ReportRange{}, fmt.Errorf("report date range spans %d days, exceeding maximum %d days", spanDays, MaxReportRangeDays)
	}
	startUTC, _, err := BoundsUTC(fromYMD, tz)
	if err != nil {
		return ReportRange{}, err
	}
	_, endUTC, err := BoundsUTC(toYMD, tz)
	if err != nil {
		return ReportRange{}, err
	}
	return ReportRange{
		FromDate: fromYMD,
		ToDate:   toYMD,
		FromUTC:  startUTC,
		ToUTC:    endUTC,
		SpanDays: spanDays,
		Timezone: tz.String(),
	}, nil
}
