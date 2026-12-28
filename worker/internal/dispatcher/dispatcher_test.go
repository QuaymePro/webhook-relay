package dispatcher

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"sync"
	"testing"
	"time"
)

type fakeRepo struct {
	mu           sync.Mutex
	claimOutbox  [][]DeliveryRef
	claimDue     [][]DeliveryRef
	released     [][]string
	outboxErr    error
	dueErr       error
	age          time.Duration
	outboxCalls  int
	dueCalls     int
	releaseCalls int
}

func (f *fakeRepo) ClaimOutboxDeliveries(_ context.Context, _ int, _ time.Duration) ([]DeliveryRef, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.outboxCalls++
	if f.outboxErr != nil {
		return nil, f.outboxErr
	}
	if len(f.claimOutbox) == 0 {
		return nil, nil
	}
	batch := f.claimOutbox[0]
	f.claimOutbox = f.claimOutbox[1:]
	return batch, nil
}

func (f *fakeRepo) ClaimDueDeliveries(_ context.Context, _ int, _ time.Duration) ([]DeliveryRef, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.dueCalls++
	if f.dueErr != nil {
		return nil, f.dueErr
	}
	if len(f.claimDue) == 0 {
		return nil, nil
	}
	batch := f.claimDue[0]
	f.claimDue = f.claimDue[1:]
	return batch, nil
}

func (f *fakeRepo) ReleaseLeases(_ context.Context, ids []string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.releaseCalls++
	f.released = append(f.released, append([]string(nil), ids...))
	return nil
}

func (f *fakeRepo) OutboxPendingAge(_ context.Context) (time.Duration, error) {
	return f.age, nil
}

type fakeQueue struct {
	mu       sync.Mutex
	enqueued []string
	fail     map[string]bool
	err      error
	depth    int64
}

func (q *fakeQueue) Enqueue(_ context.Context, deliveryID string) error {
	q.mu.Lock()
	defer q.mu.Unlock()
	if q.err != nil {
		return q.err
	}
	if q.fail[deliveryID] {
		return errors.New("redis unavailable for this ID")
	}
	q.enqueued = append(q.enqueued, deliveryID)
	return nil
}

func (q *fakeQueue) Depth(_ context.Context) (int64, error) {
	return q.depth, nil
}

type fakeMetrics struct {
	mu       sync.Mutex
	enqueued int
	depth    int64
	age      time.Duration
}

func (m *fakeMetrics) IncEnqueued() {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.enqueued++
}

func (m *fakeMetrics) SetQueueDepth(n int64) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.depth = n
}

func (m *fakeMetrics) SetOutboxAge(d time.Duration) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.age = d
}

func discardLogger() *slog.Logger {
	return slog.New(slog.NewTextHandler(io.Discard, nil))
}

func TestDrainEnqueuesOutboxAndDueDeliveries(t *testing.T) {
	repo := &fakeRepo{
		claimOutbox: [][]DeliveryRef{{{ID: "d1", EventID: "e1", TenantID: "t1"}, {ID: "d2", EventID: "e1", TenantID: "t1"}}},
		claimDue:    [][]DeliveryRef{{{ID: "d3", EventID: "e2", TenantID: "t2"}}},
		age:         3 * time.Second,
	}
	q := &fakeQueue{depth: 42}
	m := &fakeMetrics{}

	d := New(Config{Repo: repo, Queue: q, Metrics: m, Log: discardLogger(), Batch: 10, Interval: time.Second, Lease: time.Minute})
	d.Drain(context.Background())

	if len(q.enqueued) != 3 || q.enqueued[0] != "d1" || q.enqueued[1] != "d2" || q.enqueued[2] != "d3" {
		t.Fatalf("enqueued = %v", q.enqueued)
	}
	if repo.releaseCalls != 0 {
		t.Fatalf("releaseCalls = %d, want 0", repo.releaseCalls)
	}
	if m.enqueued != 3 {
		t.Fatalf("metric enqueued = %d, want 3", m.enqueued)
	}
	if m.depth != 42 {
		t.Fatalf("metric queue depth = %d, want 42", m.depth)
	}
	if m.age != 3*time.Second {
		t.Fatalf("metric outbox age = %s, want 3s", m.age)
	}
}

func TestDrainReleasesFailedEnqueuesAndContinues(t *testing.T) {
	repo := &fakeRepo{
		claimOutbox: [][]DeliveryRef{{{ID: "d1"}, {ID: "d2"}, {ID: "d3"}}},
	}
	q := &fakeQueue{fail: map[string]bool{"d2": true}}
	m := &fakeMetrics{}

	d := New(Config{Repo: repo, Queue: q, Metrics: m, Log: discardLogger()})
	d.Drain(context.Background())

	// d1 and d3 were still attempted/enqueued despite d2 failing.
	if len(q.enqueued) != 2 || q.enqueued[0] != "d1" || q.enqueued[1] != "d3" {
		t.Fatalf("enqueued = %v", q.enqueued)
	}
	if m.enqueued != 2 {
		t.Fatalf("metric enqueued = %d, want 2", m.enqueued)
	}
	if repo.releaseCalls != 1 {
		t.Fatalf("releaseCalls = %d, want 1", repo.releaseCalls)
	}
	if len(repo.released[0]) != 1 || repo.released[0][0] != "d2" {
		t.Fatalf("released = %v, want [[d2]]", repo.released)
	}
}

func TestDrainReleasesAllWhenRedisDown(t *testing.T) {
	repo := &fakeRepo{
		claimOutbox: [][]DeliveryRef{{{ID: "d1"}, {ID: "d2"}}},
		claimDue:    [][]DeliveryRef{{{ID: "d3"}}},
	}
	q := &fakeQueue{err: errors.New("dial tcp: connection refused")}
	m := &fakeMetrics{}

	d := New(Config{Repo: repo, Queue: q, Metrics: m, Log: discardLogger()})
	d.Drain(context.Background())

	if len(q.enqueued) != 0 {
		t.Fatalf("enqueued = %v, want none", q.enqueued)
	}
	if repo.releaseCalls != 2 {
		t.Fatalf("releaseCalls = %d, want 2 (one per source batch)", repo.releaseCalls)
	}
	if len(repo.released[0]) != 2 || len(repo.released[1]) != 1 {
		t.Fatalf("released = %v", repo.released)
	}
}

func TestDrainSurvivesClaimErrors(t *testing.T) {
	repo := &fakeRepo{
		outboxErr: errors.New("pg timeout"),
		claimDue:  [][]DeliveryRef{{{ID: "d3"}}},
	}
	q := &fakeQueue{}
	d := New(Config{Repo: repo, Queue: q, Metrics: &fakeMetrics{}, Log: discardLogger()})
	d.Drain(context.Background())

	// Outbox claim failed, but the due-delivery pass still ran.
	if len(q.enqueued) != 1 || q.enqueued[0] != "d3" {
		t.Fatalf("enqueued = %v, want [d3]", q.enqueued)
	}
}

func TestRunWakesOnNotifyAndStopsOnCancel(t *testing.T) {
	repo := &fakeRepo{
		claimOutbox: [][]DeliveryRef{
			{{ID: "d1"}},
			{{ID: "d2"}},
		},
	}
	q := &fakeQueue{}
	wake := make(chan struct{}, 1)
	d := New(Config{
		Repo:     repo,
		Queue:    q,
		Metrics:  &fakeMetrics{},
		Log:      discardLogger(),
		Batch:    10,
		Interval: time.Hour, // effectively disables the ticker for this test
		Lease:    time.Minute,
		Wake:     wake,
	})

	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		_ = d.Run(ctx)
		close(done)
	}()

	// Run drains immediately on startup (d1).
	waitFor(t, 2*time.Second, func() bool {
		q.mu.Lock()
		defer q.mu.Unlock()
		return len(q.enqueued) == 1
	})

	// A NOTIFY poke triggers an immediate drain (d2) without waiting for the ticker.
	wake <- struct{}{}
	waitFor(t, 2*time.Second, func() bool {
		q.mu.Lock()
		defer q.mu.Unlock()
		return len(q.enqueued) == 2 && q.enqueued[1] == "d2"
	})

	cancel()
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("dispatcher did not stop after context cancellation")
	}
}

func waitFor(t *testing.T, timeout time.Duration, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if cond() {
			return
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatal("condition not met within timeout")
}
