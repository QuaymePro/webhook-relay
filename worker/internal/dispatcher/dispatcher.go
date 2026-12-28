package dispatcher

import (
	"context"
	"log/slog"
	"time"
)

// DeliveryRef is a delivery claimed (leased) by this dispatcher instance.
type DeliveryRef struct {
	ID       string
	EventID  string
	TenantID string
}

// Repo is the Postgres-side claim boundary. Claims must be concurrency-safe:
// multiple dispatcher instances run against the same tables, so implementations
// use FOR UPDATE SKIP LOCKED and a lease (next_attempt_at).
type Repo interface {
	// ClaimOutboxDeliveries marks pending outbox rows dispatched and, in the
	// same statement, leases their still-pending deliveries to the caller.
	// This is the fan-out handoff: the API created deliveries in the event tx.
	ClaimOutboxDeliveries(ctx context.Context, limit int, lease time.Duration) ([]DeliveryRef, error)
	// ClaimDueDeliveries leases deliveries that are due for retry (failed,
	// pending) or whose previous lease expired (crash recovery, stale in_flight).
	ClaimDueDeliveries(ctx context.Context, limit int, lease time.Duration) ([]DeliveryRef, error)
	// ReleaseLeases returns claimed-but-not-enqueued deliveries to the due pool
	// immediately (e.g. Redis is down), instead of waiting for lease expiry.
	ReleaseLeases(ctx context.Context, ids []string) error
	// OutboxPendingAge returns the age of the oldest pending outbox row (0 if none).
	OutboxPendingAge(ctx context.Context) (time.Duration, error)
}

// Queue is the enqueue side of the ephemeral work queue (Redis Streams).
type Queue interface {
	Enqueue(ctx context.Context, deliveryID string) error
	Depth(ctx context.Context) (int64, error)
}

// Metrics is the dispatcher's observability surface.
type Metrics interface {
	IncEnqueued()
	SetQueueDepth(n int64)
	SetOutboxAge(d time.Duration)
}

type nopMetrics struct{}

func (nopMetrics) IncEnqueued()              {}
func (nopMetrics) SetQueueDepth(int64)       {}
func (nopMetrics) SetOutboxAge(time.Duration) {}

// Config configures a Dispatcher. All fields have safe defaults except Repo/Queue.
type Config struct {
	Repo     Repo
	Queue    Queue
	Metrics  Metrics
	Log      *slog.Logger
	Batch    int
	Interval time.Duration
	Lease    time.Duration
	// Wake is an optional signal (from Postgres LISTEN/NOTIFY) that triggers an
	// immediate drain in addition to the poll ticker.
	Wake <-chan struct{}
}

// Dispatcher moves work from Postgres (source of truth) onto Redis Streams
// (ephemeral queue). It is safe to run many replicas concurrently.
type Dispatcher struct {
	repo     Repo
	queue    Queue
	metrics  Metrics
	log      *slog.Logger
	batch    int
	interval time.Duration
	lease    time.Duration
	wake     <-chan struct{}
}

func New(cfg Config) *Dispatcher {
	if cfg.Batch <= 0 {
		cfg.Batch = 100
	}
	if cfg.Interval <= 0 {
		cfg.Interval = 250 * time.Millisecond
	}
	if cfg.Lease <= 0 {
		cfg.Lease = 60 * time.Second
	}
	if cfg.Log == nil {
		cfg.Log = slog.Default()
	}
	if cfg.Metrics == nil {
		cfg.Metrics = nopMetrics{}
	}
	return &Dispatcher{
		repo:     cfg.Repo,
		queue:    cfg.Queue,
		metrics:  cfg.Metrics,
		log:      cfg.Log,
		batch:    cfg.Batch,
		interval: cfg.Interval,
		lease:    cfg.Lease,
		wake:     cfg.Wake,
	}
}

// Run blocks until ctx is canceled. The outbox poller is the safety net: if a
// NOTIFY is lost, the ticker still drains the outbox within Interval.
func (d *Dispatcher) Run(ctx context.Context) error {
	ticker := time.NewTicker(d.interval)
	defer ticker.Stop()
	metricsTicker := time.NewTicker(time.Second)
	defer metricsTicker.Stop()

	// Drain once immediately on startup (catch up after restarts / outages).
	d.Drain(ctx)

	for {
		select {
		case <-ctx.Done():
			d.log.Info("dispatcher_shutdown")
			return nil
		case <-ticker.C:
			d.Drain(ctx)
		case <-d.wake:
			d.Drain(ctx)
		case <-metricsTicker.C:
			d.RefreshMetrics(ctx)
		}
	}
}

// Drain claims and enqueues both freshly-created fan-out deliveries (outbox)
// and due retries / expired leases. Errors are logged and retried next tick.
func (d *Dispatcher) Drain(ctx context.Context) {
	d.runStep(ctx, "outbox", func() ([]DeliveryRef, error) {
		return d.repo.ClaimOutboxDeliveries(ctx, d.batch, d.lease)
	})
	d.runStep(ctx, "due", func() ([]DeliveryRef, error) {
		return d.repo.ClaimDueDeliveries(ctx, d.batch, d.lease)
	})
	d.RefreshMetrics(ctx)
}

func (d *Dispatcher) runStep(ctx context.Context, source string, claim func() ([]DeliveryRef, error)) {
	refs, err := claim()
	if err != nil {
		if ctx.Err() == nil {
			d.log.Error("claim_failed", "source", source, "err", err)
		}
		return
	}
	if len(refs) == 0 {
		return
	}

	var failed []string
	for _, ref := range refs {
		if err := d.queue.Enqueue(ctx, ref.ID); err != nil {
			failed = append(failed, ref.ID)
			d.log.Warn("enqueue_failed",
				"source", source, "delivery_id", ref.ID, "tenant_id", ref.TenantID, "err", err)
			continue
		}
		d.metrics.IncEnqueued()
	}

	if len(failed) > 0 {
		// Redis (or the network) is unhealthy: hand the leases straight back so
		// the next tick retries immediately instead of waiting for lease expiry.
		releaseCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
		defer cancel()
		if err := d.repo.ReleaseLeases(releaseCtx, failed); err != nil {
			d.log.Error("release_leases_failed", "count", len(failed), "err", err)
		}
		d.log.Warn("enqueue_batch_failed",
			"source", source, "claimed", len(refs), "failed", len(failed))
		return
	}
	d.log.Debug("dispatched_batch", "source", source, "count", len(refs))
}

// RefreshMetrics updates gauges. Failures are logged at debug level only.
func (d *Dispatcher) RefreshMetrics(ctx context.Context) {
	qctx, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()

	if age, err := d.repo.OutboxPendingAge(qctx); err == nil {
		d.metrics.SetOutboxAge(age)
		if age > time.Minute {
			d.log.Warn("outbox_backlog", "oldest_pending_age_seconds", age.Seconds())
		}
	} else if ctx.Err() == nil {
		d.log.Debug("outbox_age_failed", "err", err)
	}

	if depth, err := d.queue.Depth(qctx); err == nil {
		d.metrics.SetQueueDepth(depth)
	} else if ctx.Err() == nil {
		d.log.Debug("queue_depth_failed", "err", err)
	}
}
