package main

import (
	"context"
	"fmt"
	"os"
	"os/signal"
	"syscall"

	"github.com/redis/go-redis/v9"

	"webhookrelay/worker/internal/config"
	"webhookrelay/worker/internal/db"
	"webhookrelay/worker/internal/dispatcher"
	"webhookrelay/worker/internal/observability"
	"webhookrelay/worker/internal/queue"
)

func main() {
	if err := run(); err != nil {
		fmt.Fprintln(os.Stderr, "dispatcher fatal:", err)
		os.Exit(1)
	}
}

func run() error {
	cfg, err := config.Load("dispatcher")
	if err != nil {
		return err
	}
	log := observability.NewLogger(cfg.LogLevel).With("role", "dispatcher")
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
	q := queue.NewRedisQueue(rdb, cfg.Stream, cfg.ConsumerGroup)

	// LISTEN/NOTIFY is the low-latency path; the ticker below is the safety net.
	listener := queue.NewOutboxListener(cfg.DatabaseURL, log)
	go listener.Run(ctx)

	d := dispatcher.New(dispatcher.Config{
		Repo:     repo,
		Queue:    q,
		Metrics:  metrics,
		Log:      log,
		Batch:    cfg.BatchSize,
		Interval: cfg.PollInterval,
		Lease:    cfg.LeaseDuration,
		Wake:     listener.Notifications(),
	})

	log.Info("dispatcher_started",
		"batch", cfg.BatchSize,
		"interval", cfg.PollInterval.String(),
		"lease", cfg.LeaseDuration.String(),
		"stream", cfg.Stream,
		"metrics_addr", cfg.MetricsAddr,
	)

	d.Run(ctx)
	return nil
}
