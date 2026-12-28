package worker

import (
	"context"
	"io"
	"log/slog"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func discardLogger() *slog.Logger {
	return slog.New(slog.NewTextHandler(io.Discard, nil))
}

func TestWorkerPoolProcessesAllJobs(t *testing.T) {
	const numJobs = 40
	var processed atomic.Int64
	var mu sync.Mutex
	seen := map[string]bool{}

	jobs := make(chan string, numJobs)
	for i := 0; i < numJobs; i++ {
		jobs <- "job-" + string(rune('a'+i%26))
	}
	close(jobs)

	pool := NewWorkerPool(8, func(_ context.Context, id string) error {
		mu.Lock()
		seen[id] = true
		mu.Unlock()
		processed.Add(1)
		return nil
	}, discardLogger())

	pool.Run(context.Background(), jobs)

	if processed.Load() != numJobs {
		t.Fatalf("processed = %d, want %d", processed.Load(), numJobs)
	}
}

func TestWorkerPoolIsBounded(t *testing.T) {
	const (
		poolSize    = 3
		numJobs     = 18
		jobDuration = 5 * time.Millisecond
	)
	var inFlight, maxInFlight atomic.Int64

	jobs := make(chan string, numJobs)
	for i := 0; i < numJobs; i++ {
		jobs <- "job"
	}
	close(jobs)

	pool := NewWorkerPool(poolSize, func(ctx context.Context, _ string) error {
		cur := inFlight.Add(1)
		defer inFlight.Add(-1)
		for {
			prev := maxInFlight.Load()
			if cur <= prev || maxInFlight.CompareAndSwap(prev, cur) {
				break
			}
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(jobDuration):
			return nil
		}
	}, discardLogger())

	pool.Run(context.Background(), jobs)

	if maxInFlight.Load() > poolSize {
		t.Fatalf("max concurrency = %d, pool size is %d", maxInFlight.Load(), poolSize)
	}
	if maxInFlight.Load() == 0 {
		t.Fatal("expected jobs to run")
	}
}

func TestWorkerPoolTimeoutCancelStopsWorkers(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	jobs := make(chan string) // never receives

	done := make(chan struct{})
	pool := NewWorkerPool(4, func(context.Context, string) error { return nil }, discardLogger())
	go func() {
		pool.Run(ctx, jobs)
		close(done)
	}()

	cancel()
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("pool did not stop after context cancellation")
	}
}

func TestWorkerPoolAppliesPerDeliveryDeadline(t *testing.T) {
	var hasDeadline atomic.Bool
	var remaining atomic.Int64

	jobs := make(chan string, 1)
	jobs <- "job"
	close(jobs)

	pool := NewWorkerPool(1, func(ctx context.Context, _ string) error {
		if dl, ok := ctx.Deadline(); ok {
			hasDeadline.Store(true)
			remaining.Store(int64(time.Until(dl)))
		}
		return nil
	}, discardLogger())
	pool.Run(context.Background(), jobs)

	if !hasDeadline.Load() {
		t.Fatal("deliver callback did not receive a context deadline")
	}
	if r := time.Duration(remaining.Load()); r <= 0 || r > DeliveryTimeout {
		t.Fatalf("remaining deadline = %s, want (0, %s]", r, DeliveryTimeout)
	}
}

func TestWorkerPoolContinuesAfterDeliveryError(t *testing.T) {
	var calls atomic.Int64
	jobs := make(chan string, 4)
	jobs <- "fails"
	jobs <- "ok"
	jobs <- "ok"
	close(jobs)

	pool := NewWorkerPool(1, func(_ context.Context, id string) error {
		calls.Add(1)
		if id == "fails" {
			return context.DeadlineExceeded
		}
		return nil
	}, discardLogger())
	pool.Run(context.Background(), jobs)

	if calls.Load() != 3 {
		t.Fatalf("calls = %d, want 3 (worker must keep processing after errors)", calls.Load())
	}
}
