package worker

import (
	"context"
	"log/slog"
	"sync"
	"time"
)

// DeliveryTimeout bounds a single delivery's HTTP attempt + outcome write. It
// sits just above the HTTP client timeout so the client's own timeout produces
// the clearer network error, while this context is the hard backstop.
const DeliveryTimeout = 15 * time.Second

// WorkerPool runs a fixed number of goroutines consuming job IDs from a channel.
//
// Why bounded? Unbounded goroutine-per-delivery blows up memory and connection
// counts when one tenant fans out to thousands of endpoints. A fixed pool is
// backpressure: the channel fills, the stream reader blocks, Redis buffers.
//
// Why a per-delivery timeout? One slow customer endpoint must never pin a
// worker (or the pool) indefinitely.
type WorkerPool struct {
	size    int
	timeout time.Duration
	deliver func(ctx context.Context, deliveryID string) error
	log     *slog.Logger
}

func NewWorkerPool(size int, deliver func(context.Context, string) error, log *slog.Logger) *WorkerPool {
	if size < 1 {
		size = 1
	}
	if log == nil {
		log = slog.Default()
	}
	return &WorkerPool{size: size, timeout: DeliveryTimeout, deliver: deliver, log: log}
}

// WithTimeout overrides the per-delivery deadline (default DeliveryTimeout).
func (p *WorkerPool) WithTimeout(d time.Duration) *WorkerPool {
	if d > 0 {
		p.timeout = d
	}
	return p
}

// Run starts `size` workers and blocks until ctx is canceled and all workers
// have returned. Jobs already buffered in `jobs` are drained before exit (the
// caller closes `jobs` after ctx cancellation).
func (p *WorkerPool) Run(ctx context.Context, jobs <-chan string) {
	var wg sync.WaitGroup
	for i := 0; i < p.size; i++ {
		wg.Add(1)
		go func(workerID int) {
			defer wg.Done()
			for {
				select {
				case <-ctx.Done():
					return
				case job, ok := <-jobs:
					if !ok {
						return
					}
					// Per-delivery timeout — never let one slow endpoint
					// block a worker indefinitely.
					dctx, cancel := context.WithTimeout(ctx, p.timeout)
					if err := p.deliver(dctx, job); err != nil {
						p.log.Warn("delivery_failed",
							"worker", workerID,
							"delivery_id", job,
							"err", err)
					}
					cancel()
				}
			}
		}(i)
	}
	wg.Wait()
}
