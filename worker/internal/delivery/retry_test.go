package delivery

import (
	"testing"
	"time"
)

func withinJitter(t *testing.T, got, base time.Duration, label string) {
	t.Helper()
	lo := time.Duration(float64(base) * 0.8)
	hi := time.Duration(float64(base) * 1.2)
	if got < lo || got > hi {
		t.Fatalf("%s: got %s, want within [%s, %s] (±20%% jitter of %s)", label, got, lo, hi, base)
	}
}

func TestNextAttemptDefaultSchedule(t *testing.T) {
	expected := map[int]time.Duration{
		1: 1 * time.Minute,
		2: 5 * time.Minute,
		3: 30 * time.Minute,
		4: 2 * time.Hour,
		5: 6 * time.Hour,
		6: 24 * time.Hour,
	}
	for attempt, base := range expected {
		for i := 0; i < 100; i++ {
			got := NextAttempt(attempt)
			if got <= 0 {
				t.Fatalf("NextAttempt(%d) = %s, want positive", attempt, got)
			}
			withinJitter(t, got, base, "attempt "+time.Duration(attempt).String())
		}
	}
}

func TestNextAttemptExhausted(t *testing.T) {
	if got := NextAttempt(7); got != 0 {
		t.Fatalf("NextAttempt(7) = %s, want 0 (dead-letter)", got)
	}
	if got := NextAttempt(99); got != 0 {
		t.Fatalf("NextAttempt(99) = %s, want 0", got)
	}
	if got := NextAttempt(0); got != 0 {
		t.Fatalf("NextAttempt(0) = %s, want 0", got)
	}
}

func TestNextAttemptCustomSchedule(t *testing.T) {
	schedule := []time.Duration{time.Second, 2 * time.Second}

	for i := 0; i < 50; i++ {
		withinJitter(t, NextAttemptFrom(schedule, 1), time.Second, "custom attempt 1")
		withinJitter(t, NextAttemptFrom(schedule, 2), 2*time.Second, "custom attempt 2")
	}
	if got := NextAttemptFrom(schedule, 3); got != 0 {
		t.Fatalf("custom schedule exhausted: got %s, want 0", got)
	}
	// Empty/nil schedule falls back to defaults.
	withinJitter(t, NextAttemptFrom(nil, 1), time.Minute, "nil schedule fallback")
}

func TestJitterSpreadsRetries(t *testing.T) {
	seen := map[time.Duration]struct{}{}
	for i := 0; i < 200; i++ {
		seen[NextAttempt(1)] = struct{}{}
	}
	if len(seen) < 10 {
		t.Fatalf("expected jitter to spread delays; only %d distinct values in 200 draws", len(seen))
	}
}
