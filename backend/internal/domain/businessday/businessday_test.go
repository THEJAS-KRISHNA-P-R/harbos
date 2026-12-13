package businessday

import (
	"testing"
	"time"
)

func TestISTBoundaryTimes(t *testing.T) {
	ist, err := LoadLocation("Asia/Kolkata")
	if err != nil {
		t.Fatalf("load IST failed: %v", err)
	}

	cases := []struct {
		name     string
		utcTime  string
		wantDate string
	}{
		// 00:15 IST on 2026-06-15 is 18:45 UTC on 2026-06-14
		{"00:15 IST (previous UTC day)", "2026-06-14T18:45:00Z", "2026-06-15"},
		// 04:59 IST on 2026-06-15 is 23:29 UTC on 2026-06-14 (harbour auction pre-open!)
		{"04:59 IST (previous UTC day)", "2026-06-14T23:29:00Z", "2026-06-15"},
		// 23:45 IST on 2026-06-15 is 18:15 UTC on 2026-06-15
		{"23:45 IST (same UTC day)", "2026-06-15T18:15:00Z", "2026-06-15"},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			ts, err := time.Parse(time.RFC3339, tc.utcTime)
			if err != nil {
				t.Fatalf("parse time: %v", err)
			}
			got := For(ts, ist)
			if got != tc.wantDate {
				t.Fatalf("For(%s, IST) = %s, want %s", tc.utcTime, got, tc.wantDate)
			}
		})
	}
}

func TestResolveReportRange92DayLimit(t *testing.T) {
	ist, _ := LoadLocation("Asia/Kolkata")
	now := time.Date(2026, 6, 15, 0, 0, 0, 0, ist)

	// 92 days inclusive: 2026-03-16 .. 2026-06-15 -> OK
	r, err := ResolveReportRange("2026-03-16", "2026-06-15", ist, now)
	if err != nil {
		t.Fatalf("expected 92-day span to pass, got %v", err)
	}
	if r.SpanDays != 92 {
		t.Fatalf("expected spanDays=92, got %d", r.SpanDays)
	}

	// 93 days inclusive -> rejected
	if _, err := ResolveReportRange("2026-03-15", "2026-06-15", ist, now); err == nil {
		t.Fatalf("expected 93-day range to be rejected")
	}

	// Inverted range -> rejected
	if _, err := ResolveReportRange("2026-06-16", "2026-06-15", ist, now); err == nil {
		t.Fatalf("expected inverted range to be rejected")
	}
}
