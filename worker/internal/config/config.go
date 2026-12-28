package config

import (
	"errors"
	"fmt"
	"os"
	"strconv"
	"strings"
	"time"
)

// DevSecretsKey matches DEV_SECRETS_KEY in api/src/config/env.ts. Production
// deployments must set SECRETS_KEY explicitly (base64, 32 bytes) on both planes.
const DevSecretsKey = "MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY="

// Config is the fully-resolved runtime configuration for a dispatcher or worker process.
type Config struct {
	DatabaseURL           string
	RedisURL              string
	Stream                string
	ConsumerGroup         string
	ConsumerName          string
	PoolSize              int
	BatchSize             int
	PollInterval          time.Duration
	LeaseDuration         time.Duration
	DeliveryTimeout       time.Duration
	HTTPTimeout           time.Duration
	MetricsAddr           string
	LogLevel              string
	SecretsKey            string
	AllowPrivateEndpoints bool
	MaxAttempts           int
	// RetrySchedule overrides the default backoff delays (after attempt 1..N).
	// Empty means use delivery.defaultSchedule. Intended for e2e tests.
	RetrySchedule []time.Duration
}

// Load reads configuration from the environment. role is "worker" or "dispatcher".
func Load(role string) (*Config, error) {
	dbURL := os.Getenv("DATABASE_URL")
	if dbURL == "" {
		return nil, errors.New("DATABASE_URL is required")
	}

	hostname, _ := os.Hostname()
	if hostname == "" {
		hostname = "host"
	}

	defaultMetrics := ":9091"
	if role == "worker" {
		defaultMetrics = ":9092"
	}

	cfg := &Config{
		DatabaseURL:           dbURL,
		RedisURL:              getEnv("REDIS_URL", "redis://localhost:6379"),
		Stream:                getEnv("REDIS_STREAM", "webhook:deliveries"),
		ConsumerGroup:         getEnv("REDIS_GROUP", "webhook-workers"),
		ConsumerName:          getEnv("CONSUMER_NAME", fmt.Sprintf("%s-%s-%d", role, hostname, os.Getpid())),
		PoolSize:              getEnvInt("WORKER_POOL_SIZE", 32),
		BatchSize:             getEnvInt("DISPATCHER_BATCH_SIZE", 100),
		PollInterval:          getEnvDuration("DISPATCHER_POLL_INTERVAL", 250*time.Millisecond),
		LeaseDuration:         getEnvDuration("DELIVERY_LEASE_DURATION", 60*time.Second),
		DeliveryTimeout:       getEnvDuration("DELIVERY_TIMEOUT", 15*time.Second),
		HTTPTimeout:           getEnvDuration("DELIVERY_HTTP_TIMEOUT", 10*time.Second),
		MetricsAddr:           getEnv("METRICS_ADDR", defaultMetrics),
		LogLevel:              getEnv("LOG_LEVEL", "info"),
		SecretsKey:            getEnv("SECRETS_KEY", DevSecretsKey),
		AllowPrivateEndpoints: getEnvBool("ALLOW_PRIVATE_ENDPOINTS", false),
		MaxAttempts:           getEnvInt("DELIVERY_MAX_ATTEMPTS", 7),
	}

	if cfg.PoolSize < 1 {
		return nil, errors.New("WORKER_POOL_SIZE must be >= 1")
	}
	if cfg.BatchSize < 1 {
		return nil, errors.New("DISPATCHER_BATCH_SIZE must be >= 1")
	}
	if cfg.LeaseDuration < 5*time.Second {
		return nil, errors.New("DELIVERY_LEASE_DURATION must be >= 5s")
	}
	if cfg.DeliveryTimeout <= 0 || cfg.HTTPTimeout <= 0 {
		return nil, errors.New("delivery timeouts must be positive")
	}

	if raw := strings.TrimSpace(os.Getenv("RETRY_SCHEDULE")); raw != "" {
		parts := strings.Split(raw, ",")
		for _, p := range parts {
			p = strings.TrimSpace(p)
			if p == "" {
				continue
			}
			d, err := time.ParseDuration(p)
			if err != nil || d <= 0 {
				return nil, fmt.Errorf("invalid RETRY_SCHEDULE entry %q", p)
			}
			cfg.RetrySchedule = append(cfg.RetrySchedule, d)
		}
	}

	return cfg, nil
}

func getEnv(key, fallback string) string {
	if v := strings.TrimSpace(os.Getenv(key)); v != "" {
		return v
	}
	return fallback
}

func getEnvInt(key string, fallback int) int {
	v := strings.TrimSpace(os.Getenv(key))
	if v == "" {
		return fallback
	}
	n, err := strconv.Atoi(v)
	if err != nil {
		return fallback
	}
	return n
}

func getEnvDuration(key string, fallback time.Duration) time.Duration {
	v := strings.TrimSpace(os.Getenv(key))
	if v == "" {
		return fallback
	}
	d, err := time.ParseDuration(v)
	if err != nil {
		return fallback
	}
	return d
}

func getEnvBool(key string, fallback bool) bool {
	v := strings.ToLower(strings.TrimSpace(os.Getenv(key)))
	switch v {
	case "1", "true", "yes", "on":
		return true
	case "0", "false", "no", "off":
		return false
	default:
		return fallback
	}
}
