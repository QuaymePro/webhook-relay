package delivery

import (
	"math/rand"
	"time"
)

// defaultSchedule holds the delay AFTER each failed attempt:
//
//	attempt 1 fails -> ~1m   before attempt 2
//	attempt 2 fails -> ~5m   before attempt 3
//	attempt 3 fails -> ~30m  before attempt 4
//	attempt 4 fails -> ~2h   before attempt 5
//	attempt 5 fails -> ~6h   before attempt 6
//	attempt 6 fails -> ~24h  before attempt 7
//	attempt 7 fails -> dead-letter (NextAttempt returns 0)
//
// Each delay gets ±20% jitter so 10k endpoints failing at once do not retry in
// lockstep (thundering herd).
var defaultSchedule = []time.Duration{
	1 * time.Minute,
	5 * time.Minute,
	30 * time.Minute,
	2 * time.Hour,
	6 * time.Hour,
	24 * time.Hour,
}

// NextAttempt returns the delay before the next attempt after `attempt` failures
// using the default schedule. It returns 0 when retries are exhausted.
func NextAttempt(attempt int) time.Duration {
	return NextAttemptFrom(nil, attempt)
}

// NextAttemptFrom is NextAttempt with an optional custom schedule (used by
// tests via RETRY_SCHEDULE). A nil/empty schedule falls back to the default.
func NextAttemptFrom(schedule []time.Duration, attempt int) time.Duration {
	base := schedule
	if len(base) == 0 {
		base = defaultSchedule
	}
	if attempt < 1 || attempt > len(base) {
		return 0 // exhausted -> dead-letter
	}
	delay := base[attempt-1]
	// ±20% jitter
	jitter := 0.8 + 0.4*rand.Float64()
	return time.Duration(float64(delay) * jitter)
}
