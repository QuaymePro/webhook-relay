package observability

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"time"

	"github.com/prometheus/client_golang/prometheus"
	"github.com/prometheus/client_golang/prometheus/collectors"
	"github.com/prometheus/client_golang/prometheus/promhttp"
)

// Metrics owns the worker/dispatcher Prometheus registry and metric vectors.
// Metric names match docs/architecture.md and README.md.
type Metrics struct {
	registry            *prometheus.Registry
	deliveriesAttempted *prometheus.CounterVec
	deliveryDuration    *prometheus.HistogramVec
	deliveriesEnqueued  prometheus.Counter
	workerPoolInUse     prometheus.Gauge
	queueDepth          prometheus.Gauge
	outboxAge           prometheus.Gauge
}

// NewMetrics builds an isolated registry (safe for tests) with the Go/process collectors.
func NewMetrics() *Metrics {
	reg := prometheus.NewRegistry()
	reg.MustRegister(
		collectors.NewGoCollector(),
		collectors.NewProcessCollector(collectors.ProcessCollectorOpts{}),
	)

	m := &Metrics{
		registry: reg,
		deliveriesAttempted: prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "webhook_deliveries_attempted_total",
			Help: "Delivery attempts by tenant and outcome (success, retryable_4xx, terminal_4xx, server_error, network_error, ssrf_rejected).",
		}, []string{"tenant_id", "outcome"}),
		deliveryDuration: prometheus.NewHistogramVec(prometheus.HistogramOpts{
			Name:    "webhook_delivery_duration_seconds",
			Help:    "End-to-end HTTP attempt duration by tenant.",
			Buckets: []float64{0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 15},
		}, []string{"tenant_id"}),
		deliveriesEnqueued: prometheus.NewCounter(prometheus.CounterOpts{
			Name: "webhook_deliveries_enqueued_total",
			Help: "Delivery IDs successfully enqueued onto Redis Streams by the dispatcher.",
		}),
		workerPoolInUse: prometheus.NewGauge(prometheus.GaugeOpts{
			Name: "webhook_worker_pool_in_use",
			Help: "Number of worker goroutines currently delivering.",
		}),
		queueDepth: prometheus.NewGauge(prometheus.GaugeOpts{
			Name: "webhook_queue_depth",
			Help: "Approximate length of the Redis delivery stream.",
		}),
		outboxAge: prometheus.NewGauge(prometheus.GaugeOpts{
			Name: "webhook_outbox_age_seconds",
			Help: "Age in seconds of the oldest pending outbox row. Alert if > 30s.",
		}),
	}
	reg.MustRegister(
		m.deliveriesAttempted,
		m.deliveryDuration,
		m.deliveriesEnqueued,
		m.workerPoolInUse,
		m.queueDepth,
		m.outboxAge,
	)
	return m
}

// DeliveryAttempt records one HTTP delivery attempt and its latency.
func (m *Metrics) DeliveryAttempt(tenantID, outcome string, d time.Duration) {
	m.deliveriesAttempted.WithLabelValues(tenantID, outcome).Inc()
	m.deliveryDuration.WithLabelValues(tenantID).Observe(d.Seconds())
}

func (m *Metrics) IncEnqueued()                         { m.deliveriesEnqueued.Inc() }
func (m *Metrics) SetWorkerPoolInUse(n int)             { m.workerPoolInUse.Set(float64(n)) }
func (m *Metrics) SetQueueDepth(n int64)                { m.queueDepth.Set(float64(n)) }
func (m *Metrics) SetOutboxAge(d time.Duration)         { m.outboxAge.Set(d.Seconds()) }
func (m *Metrics) Registry() *prometheus.Registry       { return m.registry }

// Start serves /metrics and /healthz on addr in a background goroutine.
func (m *Metrics) Start(addr string, log *slog.Logger) *http.Server {
	mux := http.NewServeMux()
	mux.Handle("/metrics", promhttp.HandlerFor(m.registry, promhttp.HandlerOpts{}))
	mux.HandleFunc("/healthz", func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("ok\n"))
	})
	srv := &http.Server{
		Addr:              addr,
		Handler:           mux,
		ReadHeaderTimeout: 5 * time.Second,
	}
	go func() {
		if err := srv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
			log.Error("metrics_server_failed", "addr", addr, "err", err)
		}
	}()
	return srv
}

// Shutdown drains the metrics server with a bounded timeout.
func Shutdown(srv *http.Server) {
	if srv == nil {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	_ = srv.Shutdown(ctx)
}
