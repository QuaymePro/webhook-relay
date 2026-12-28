package delivery

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"strconv"
	"time"
)

const (
	DefaultMaxAttempts   = 7
	maxResponseBodyBytes = 4096
	maxErrorLength       = 1000
	UserAgent            = "WebhookRelay/1.0"
	defaultHTTPTimeout   = 10 * time.Second
)

// Metrics is the narrow observability surface the Deliverer needs.
type Metrics interface {
	DeliveryAttempt(tenantID, outcome string, duration time.Duration)
}

type nopMetrics struct{}

func (nopMetrics) DeliveryAttempt(string, string, time.Duration) {}

// Config wires the Deliverer's dependencies. Zero values are filled with safe defaults.
type Config struct {
	Client                *http.Client
	Repo                  Repo
	Metrics               Metrics
	Log                   *slog.Logger
	SecretsKey            string
	AllowPrivateEndpoints bool
	// HTTPTimeout bounds a single HTTP attempt (default 10s). Ignored when
	// Client is supplied explicitly.
	HTTPTimeout   time.Duration
	MaxAttempts   int
	RetrySchedule []time.Duration
	Now           func() time.Time
}

// Deliverer performs one HTTP delivery attempt per Deliver call. It owns the
// signing scheme, SSRF guard, retry classification and outcome persistence.
type Deliverer struct {
	client        *http.Client
	repo          Repo
	metrics       Metrics
	log           *slog.Logger
	secretsKey    string
	allowPrivate  bool
	maxAttempts   int
	retrySchedule []time.Duration
	now           func() time.Time
}

func NewDeliverer(cfg Config) *Deliverer {
	if cfg.Client == nil {
		httpTimeout := cfg.HTTPTimeout
		if httpTimeout <= 0 {
			httpTimeout = defaultHTTPTimeout
		}
		cfg.Client = NewSSRFSafeClient(httpTimeout, cfg.AllowPrivateEndpoints)
	}
	if cfg.Metrics == nil {
		cfg.Metrics = nopMetrics{}
	}
	if cfg.Log == nil {
		cfg.Log = slog.Default()
	}
	if cfg.MaxAttempts <= 0 {
		cfg.MaxAttempts = DefaultMaxAttempts
	}
	if cfg.Now == nil {
		cfg.Now = time.Now
	}
	return &Deliverer{
		client:        cfg.Client,
		repo:          cfg.Repo,
		metrics:       cfg.Metrics,
		log:           cfg.Log,
		secretsKey:    cfg.SecretsKey,
		allowPrivate:  cfg.AllowPrivateEndpoints,
		maxAttempts:   cfg.MaxAttempts,
		retrySchedule: cfg.RetrySchedule,
		now:           cfg.Now,
	}
}

// Deliver executes exactly one attempt for deliveryID.
//
// Outcomes:
//   - 2xx                         -> succeeded
//   - 408, 429, 5xx, network err  -> failed (retry scheduled) or dead when exhausted
//   - other 4xx                   -> dead immediately (customer bug; retrying wastes time)
//   - SSRF / bad URL / bad secret -> dead immediately
func (d *Deliverer) Deliver(ctx context.Context, deliveryID string) error {
	del, err := d.repo.GetDelivery(ctx, deliveryID)
	if err != nil {
		return err
	}
	// Stale/duplicate queue entry for a terminal delivery: nothing to do.
	if del.Status == "succeeded" || del.Status == "dead" {
		return nil
	}

	now := d.now()
	attemptNumber := del.AttemptCount + 1
	emptyHeaders := map[string]string{}

	// 1. SSRF guard — re-validate the URL EVERY time (DNS can change -> rebinding).
	if err := ValidateURL(del.EndpointURL, d.allowPrivate); err != nil {
		reason := "invalid_endpoint_url"
		if errors.Is(err, ErrSSRFBlocked) {
			reason = "ssrf_rejected"
		}
		d.metrics.DeliveryAttempt(del.TenantID, reason, 0)
		attempt := Attempt{
			AttemptNumber:  attemptNumber,
			RequestHeaders: emptyHeaders,
			Error:          truncate(reason+": "+err.Error(), maxErrorLength),
		}
		return d.terminate(ctx, del, nil, reason, attempt)
	}

	// 2. Decrypt signing secret(s). The current secret is required; the previous
	//    secret (rotation grace window) is optional dual-signing material.
	secret, err := DecryptSecret(del.Secret, d.secretsKey)
	if err != nil {
		d.metrics.DeliveryAttempt(del.TenantID, "secret_decrypt_failed", 0)
		attempt := Attempt{
			AttemptNumber:  attemptNumber,
			RequestHeaders: emptyHeaders,
			Error:          truncate("secret_decrypt_failed: "+err.Error(), maxErrorLength),
		}
		return d.terminate(ctx, del, nil, "secret_decrypt_failed", attempt)
	}
	previousSecret := ""
	if del.PreviousSecret != "" && del.PreviousSecretExpiresAt != nil && now.Before(*del.PreviousSecretExpiresAt) {
		if prev, perr := DecryptSecret(del.PreviousSecret, d.secretsKey); perr == nil {
			previousSecret = prev
		} else {
			d.log.Warn("previous_secret_decrypt_failed",
				"delivery_id", del.ID, "tenant_id", del.TenantID, "err", perr)
		}
	}

	// 3. Build payload + signature.
	body := del.Payload
	ts := now.Unix()
	headers := map[string]string{
		"Content-Type":        "application/json",
		"User-Agent":          UserAgent,
		"X-Webhook-Id":        del.ID,
		"X-Webhook-Timestamp": strconv.FormatInt(ts, 10),
		"X-Webhook-Signature": Sign(secret, ts, body),
	}
	if previousSecret != "" {
		// Dual-sign during the rotation grace window so customers can roll
		// their verification secret without dropping in-flight deliveries.
		headers["X-Webhook-Signature-Previous"] = Sign(previousSecret, ts, body)
	}

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, del.EndpointURL, bytes.NewReader(body))
	if err != nil {
		return d.retryOrTerminate(ctx, del, nil, "request_build", headers, "", 0, err, now)
	}
	for k, v := range headers {
		req.Header.Set(k, v)
	}

	// 4. Execute. The HTTP client timeout (10s) and the per-delivery context
	//    timeout (15s) both bound this call; a slow endpoint cannot pin a worker.
	start := time.Now()
	resp, err := d.client.Do(req)
	duration := time.Since(start)
	durationMS := int(duration.Milliseconds())
	if err != nil {
		d.metrics.DeliveryAttempt(del.TenantID, "network_error", duration)
		return d.retryOrTerminate(ctx, del, nil, "network_error", headers, "", durationMS, err, now)
	}
	defer func() {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, maxResponseBodyBytes))
		_ = resp.Body.Close()
	}()

	snippetBytes, _ := io.ReadAll(io.LimitReader(resp.Body, maxResponseBodyBytes))
	snippet := string(snippetBytes)
	status := resp.StatusCode
	statusPtr := &status

	// 5. Classify outcome.
	switch {
	case status >= 200 && status < 300:
		d.metrics.DeliveryAttempt(del.TenantID, "success", duration)
		attempt := Attempt{
			AttemptNumber:  attemptNumber,
			RequestHeaders: headers,
			ResponseStatus: statusPtr,
			ResponseBody:   snippet,
			DurationMS:     durationMS,
		}
		dbCtx, cancel := outcomeContext(ctx)
		defer cancel()
		if err := d.repo.MarkSucceeded(dbCtx, del.ID, status, attempt); err != nil {
			return fmt.Errorf("mark_succeeded: %w", err)
		}
		d.log.Info("delivery_attempt",
			"delivery_id", del.ID,
			"tenant_id", del.TenantID,
			"endpoint_id", del.EndpointID,
			"attempt", attemptNumber,
			"status_code", status,
			"outcome", "success",
			"duration_ms", durationMS,
		)
		return nil

	case status == http.StatusRequestTimeout || status == http.StatusTooManyRequests:
		// Retryable 4xx: timeout / rate limited. Respect nothing fancy here:
		// our jittered exponential backoff is the pacing mechanism.
		d.metrics.DeliveryAttempt(del.TenantID, "retryable_4xx", duration)
		return d.retryOrTerminate(ctx, del, statusPtr, fmt.Sprintf("http_%d", status), headers, snippet, durationMS, nil, now)

	case status >= 400 && status < 500:
		// Other 4xx: terminal. Retrying a misconfigured endpoint wastes retries.
		d.metrics.DeliveryAttempt(del.TenantID, "terminal_4xx", duration)
		attempt := Attempt{
			AttemptNumber:  attemptNumber,
			RequestHeaders: headers,
			ResponseStatus: statusPtr,
			ResponseBody:   snippet,
			DurationMS:     durationMS,
			Error:          fmt.Sprintf("http_%d", status),
		}
		return d.terminate(ctx, del, statusPtr, fmt.Sprintf("http_%d", status), attempt)

	default:
		// 5xx and anything unexpected: retryable.
		d.metrics.DeliveryAttempt(del.TenantID, "server_error", duration)
		return d.retryOrTerminate(ctx, del, statusPtr, fmt.Sprintf("http_%d", status), headers, snippet, durationMS, nil, now)
	}
}

// retryOrTerminate schedules the next attempt, or dead-letters when the retry
// budget / schedule is exhausted.
func (d *Deliverer) retryOrTerminate(
	ctx context.Context,
	del *Delivery,
	statusCode *int,
	reason string,
	headers map[string]string,
	responseBody string,
	durationMS int,
	cause error,
	now time.Time,
) error {
	attemptNumber := del.AttemptCount + 1
	errText := reason
	if cause != nil {
		errText = reason + ": " + cause.Error()
	}
	errText = truncate(errText, maxErrorLength)

	attempt := Attempt{
		AttemptNumber:  attemptNumber,
		RequestHeaders: headers,
		ResponseStatus: statusCode,
		ResponseBody:   responseBody,
		DurationMS:     durationMS,
		Error:          errText,
	}

	if attemptNumber >= d.maxAttempts {
		return d.terminate(ctx, del, statusCode, errText, attempt)
	}
	delay := NextAttemptFrom(d.retrySchedule, attemptNumber)
	if delay <= 0 {
		// Schedule exhausted -> dead-letter.
		return d.terminate(ctx, del, statusCode, errText, attempt)
	}

	next := now.Add(delay)
	dbCtx, cancel := outcomeContext(ctx)
	defer cancel()
	if err := d.repo.MarkRetry(dbCtx, del.ID, statusCode, next, attempt); err != nil {
		return fmt.Errorf("mark_retry: %w", err)
	}

	d.log.Warn("delivery_attempt",
		"delivery_id", del.ID,
		"tenant_id", del.TenantID,
		"endpoint_id", del.EndpointID,
		"attempt", attemptNumber,
		"outcome", "retry_scheduled",
		"error", errText,
		"next_attempt_at", next.UTC().Format(time.RFC3339),
		"duration_ms", durationMS,
	)
	return nil
}

// terminate moves the delivery to `dead` (DLQ) and records the final attempt.
func (d *Deliverer) terminate(
	ctx context.Context,
	del *Delivery,
	statusCode *int,
	reason string,
	attempt Attempt,
) error {
	if attempt.RequestHeaders == nil {
		attempt.RequestHeaders = map[string]string{}
	}
	if attempt.Error == "" {
		attempt.Error = reason
	}
	dbCtx, cancel := outcomeContext(ctx)
	defer cancel()
	if err := d.repo.MarkDead(dbCtx, del.ID, statusCode, reason, attempt); err != nil {
		return fmt.Errorf("mark_dead: %w", err)
	}
	d.log.Warn("delivery_attempt",
		"delivery_id", del.ID,
		"tenant_id", del.TenantID,
		"endpoint_id", del.EndpointID,
		"attempt", attempt.AttemptNumber,
		"outcome", "dead",
		"reason", reason,
		"duration_ms", attempt.DurationMS,
	)
	return nil
}

// outcomeContext lets outcome writes complete during graceful shutdown even if
// the delivery context was canceled (bounded to 5s).
func outcomeContext(ctx context.Context) (context.Context, context.CancelFunc) {
	return context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
}

func truncate(s string, max int) string {
	if len(s) <= max {
		return s
	}
	return s[:max]
}
