package main

import (
	"context"
	"fmt"
	"os"
	"os/signal"
	"strings"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/redis/go-redis/v9"

	"webhookrelay/worker/internal/config"
	"webhookrelay/worker/internal/db"
	"webhookrelay/worker/internal/delivery"
	"webhookrelay/worker/internal/observability"
	"webhookrelay/worker/internal/queue"
	"webhookrelay/worker/internal/worker"
)

const poolDrainTimeout = 20 * time.Second

func main() {
	if err := run(); err != nil {
		fmt.Fprintln(os.Stderr, "worker fatal:", err)
		os.Exit(1)
	}
}

func run() error {
	cfg, err := config.Load("worker")
	if err != nil {
		return err
	}
	log := observability.NewLogger(cfg.LogLevel).With("role", "worker")
	metrics := observability.NewMetrics()
	metricsSrv := metrics.Start(cfg.MetricsAddr, log)
	defer observability.Shutdown(metricsSrv)

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	pool, err := db.Connect(ctx, cfg.DatabaseURL)
	if err != nil {
		return err
	}
	defer pool.Close()

	redisOpts, err := redis.ParseURL(cfg.RedisURL)
	if err != nil {
		return fmt.Errorf("parse REDIS_URL: %w", err)
	}
	rdb := redis.NewClient(redisOpts)
	defer func() { _ = rdb.Close() }()

	repo := db.NewPostgres(pool)
	deliverer := delivery.NewDeliverer(delivery.Config{
		Repo:                  repo,
		Metrics:               metrics,
		Log:                   log,
		SecretsKey:            cfg.SecretsKey,
		AllowPrivateEndpoints: cfg.AllowPrivateEndpoints,
		HTTPTimeout:           cfg.HTTPTimeout,
		MaxAttempts:           cfg.MaxAttempts,
		RetrySchedule:         cfg.RetrySchedule,
	})

	consumer := queue.NewRedisConsumer(rdb, cfg.Stream, cfg.ConsumerGroup, cfg.ConsumerName)

	// Wait for Redis + consumer group at startup (Redis may still be booting).
	for {
		if err := consumer.EnsureGroup(ctx); err == nil {
			break
		} else {
			log.Warn("redis_group_not_ready", "err", err)
		}
		select {
		case <-ctx.Done():
			return nil
		case <-time.After(time.Second):
		}
	}

	var inUse atomic.Int64
	deliverFn := func(dctx context.Context, deliveryID string) error {
		metrics.SetWorkerPoolInUse(int(inUse.Add(1)))
		defer metrics.SetWorkerPoolInUse(int(inUse.Add(-1)))
		return deliverer.Deliver(dctx, deliveryID)
	}

	jobs := make(chan string, cfg.PoolSize*2)
	poolCtx, cancelPool := context.WithCancel(context.Background())
	defer cancelPool()
	poolDone := make(chan struct{})
	go func() {
		defer close(poolDone)
		worker.NewWorkerPool(cfg.PoolSize, deliverFn, log).WithTimeout(cfg.DeliveryTimeout).Run(poolCtx, jobs)
	}()

	log.Info("worker_started",
		"pool_size", cfg.PoolSize,
		"stream", cfg.Stream,
		"consumer_group", cfg.ConsumerGroup,
		"consumer", cfg.ConsumerName,
		"metrics_addr", cfg.MetricsAddr,
	)

	// Reader loop: runs in the main goroutine until the signal context is done.
readLoop:
	for {
		msgs, err := consumer.Read(ctx, time.Second, int64(cfg.PoolSize))
		if err != nil {
			if ctx.Err() != nil {
				break
			}
			log.Warn("stream_read_failed", "err", err)
			if strings.Contains(err.Error(), "NOGROUP") {
				_ = consumer.EnsureGroup(ctx)
			}
			select {
			case <-ctx.Done():
				break readLoop
			case <-time.After(500 * time.Millisecond):
			}
			continue
		}
		if len(msgs) == 0 {
			continue
		}

		ackIDs := make([]string, 0, len(msgs))
		deliveryIDs := make([]string, 0, len(msgs))
		for _, m := range msgs {
			ackIDs = append(ackIDs, m.ID)
			if id, ok := m.Values["delivery_id"].(string); ok && id != "" {
				deliveryIDs = append(deliveryIDs, id)
			}
		}

		// Ack on receipt: the Postgres delivery lease (forged by the dispatcher)
		// is the durability mechanism, so there is no need to hold the stream PEL
		// for the duration of an HTTP call.
		ackCtx, cancelAck := context.WithTimeout(context.Background(), 2*time.Second)
		if err := consumer.Ack(ackCtx, ackIDs...); err != nil {
			log.Warn("stream_ack_failed", "count", len(ackIDs), "err", err)
		}
		cancelAck()

		for _, id := range deliveryIDs {
			select {
			case jobs <- id:
			case <-ctx.Done():
				break readLoop
			}
		}
	}

	// Graceful shutdown: stop reading, close the job channel and let workers
	// finish everything already buffered (bounded by poolDrainTimeout).
	log.Info("worker_shutdown_started", "queued", len(jobs))
	close(jobs)
	select {
	case <-poolDone:
		log.Info("worker_shutdown_complete")
	case <-time.After(poolDrainTimeout):
		log.Warn("worker_shutdown_timeout", "timeout", poolDrainTimeout.String())
		cancelPool()
		<-poolDone
	}
	return nil
}
