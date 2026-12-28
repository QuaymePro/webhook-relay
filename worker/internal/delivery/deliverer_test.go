package delivery

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
)

type succeededCall struct {
	deliveryID string
	statusCode int
	attempt    Attempt
}

type retryCall struct {
	deliveryID    string
	statusCode    *int
	nextAttemptAt time.Time
	attempt       Attempt
}

type deadCall struct {
	deliveryID string
	statusCode *int
	reason     string
	attempt    Attempt
}

type fakeRepo struct {
	mu        sync.Mutex
	del       *Delivery
	getErr    error
	succeeded []succeededCall
	retries   []retryCall
	deads     []deadCall
}

func (f *fakeRepo) GetDelivery(_ context.Context, _ string) (*Delivery, error) {
	if f.getErr != nil {
		return nil, f.getErr
	}
	if f.del == nil {
		return nil, ErrNotFound
	}
	cp := *f.del
	return &cp, nil
}

func (f *fakeRepo) MarkSucceeded(_ context.Context, deliveryID string, statusCode int, attempt Attempt) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.succeeded = append(f.succeeded, succeededCall{deliveryID, statusCode, attempt})
	return nil
}

func (f *fakeRepo) MarkRetry(_ context.Context, deliveryID string, statusCode *int, nextAttemptAt time.Time, attempt Attempt) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.retries = append(f.retries, retryCall{deliveryID, statusCode, nextAttemptAt, attempt})
	return nil
}

func (f *fakeRepo) MarkDead(_ context.Context, deliveryID string, statusCode *int, reason string, attempt Attempt) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.deads = append(f.deads, deadCall{deliveryID, statusCode, reason, attempt})
	return nil
}

type fakeMetrics struct {
	mu       sync.Mutex
	outcomes []string
}

func (m *fakeMetrics) DeliveryAttempt(_ string, outcome string, _ time.Duration) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.outcomes = append(m.outcomes, outcome)
}

func (m *fakeMetrics) onlyOutcome(t *testing.T) string {
	t.Helper()
	m.mu.Lock()
	defer m.mu.Unlock()
	if len(m.outcomes) != 1 {
		t.Fatalf("expected exactly 1 metric outcome, got %v", m.outcomes)
	}
	return m.outcomes[0]
}

func discardLogger() *slog.Logger {
	return slog.New(slog.NewTextHandler(io.Discard, nil))
}

var fixedNow = time.Unix(1700000000, 0).UTC()

func newTestDeliverer(repo Repo, metrics Metrics, client *http.Client, schedule []time.Duration) *Deliverer {
	if client == nil {
		client = NewSSRFSafeClient(2*time.Second, true)
	}
	return NewDeliverer(Config{
		Client:                client,
		Repo:                  repo,
		Metrics:               metrics,
		Log:                   discardLogger(),
		SecretsKey:            testKey,
		AllowPrivateEndpoints: true,
		MaxAttempts:           7,
		RetrySchedule:         schedule,
		Now:                   func() time.Time { return fixedNow },
	})
}

func baseDelivery(url, secret string) *Delivery {
	return &Delivery{
		ID:           "d1",
		EventID:      "e1",
		EndpointID:   "ep1",
		TenantID:     "t1",
		Status:       "in_flight",
		AttemptCount: 0,
		EventType:    "invoice.paid",
		Payload:      []byte(`{"id":"inv_1"}`),
		EndpointURL:  url,
		Secret:       secret,
	}
}

type capturedRequest struct {
	headers http.Header
	body    []byte
}

func captureServer(t *testing.T, handler func(w http.ResponseWriter, r *http.Request, body []byte)) (*httptest.Server, *capturedRequest) {
	t.Helper()
	cap := &capturedRequest{}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		cap.headers = r.Header.Clone()
		cap.body = body
		handler(w, r, body)
	}))
	t.Cleanup(srv.Close)
	return srv, cap
}

func TestDeliverSuccessSignsAndPersists(t *testing.T) {
	repo := &fakeRepo{}
	metrics := &fakeMetrics{}
	srv, cap := captureServer(t, func(w http.ResponseWriter, r *http.Request, body []byte) {
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("ok"))
	})
	repo.del = baseDelivery(srv.URL+"/hook", "whsec_plain")

	d := newTestDeliverer(repo, metrics, nil, nil)
	if err := d.Deliver(context.Background(), "d1"); err != nil {
		t.Fatalf("Deliver: %v", err)
	}

	if metrics.onlyOutcome(t) != "success" {
		t.Fatalf("unexpected outcome %q", metrics.outcomes[0])
	}
	if len(repo.succeeded) != 1 || len(repo.retries) != 0 || len(repo.deads) != 0 {
		t.Fatalf("unexpected repo calls: succeeded=%d retries=%d deads=%d", len(repo.succeeded), len(repo.retries), len(repo.deads))
	}
	call := repo.succeeded[0]
	if call.deliveryID != "d1" || call.statusCode != 200 {
		t.Fatalf("unexpected mark succeeded call: %+v", call)
	}
	if call.attempt.AttemptNumber != 1 || call.attempt.DurationMS < 0 || call.attempt.ResponseBody != "ok" {
		t.Fatalf("unexpected attempt audit: %+v", call.attempt)
	}
	if call.attempt.ResponseStatus == nil || *call.attempt.ResponseStatus != 200 {
		t.Fatalf("attempt response status missing")
	}

	// Wire-level assertions on the captured request.
	if string(cap.body) != `{"id":"inv_1"}` {
		t.Fatalf("body = %q", cap.body)
	}
	if cap.headers.Get("Content-Type") != "application/json" {
		t.Fatalf("content-type = %q", cap.headers.Get("Content-Type"))
	}
	if cap.headers.Get("User-Agent") != UserAgent {
		t.Fatalf("user-agent = %q", cap.headers.Get("User-Agent"))
	}
	if cap.headers.Get("X-Webhook-Id") != "d1" {
		t.Fatalf("X-Webhook-Id = %q", cap.headers.Get("X-Webhook-Id"))
	}
	ts, err := strconv.ParseInt(cap.headers.Get("X-Webhook-Timestamp"), 10, 64)
	if err != nil || ts != fixedNow.Unix() {
		t.Fatalf("X-Webhook-Timestamp = %q (err=%v)", cap.headers.Get("X-Webhook-Timestamp"), err)
	}
	sig := cap.headers.Get("X-Webhook-Signature")
	if !strings.HasPrefix(sig, "v1=") {
		t.Fatalf("signature header = %q", sig)
	}
	if !Verify("whsec_plain", ts, cap.body, sig) {
		t.Fatal("signature on the wire does not verify with the endpoint secret")
	}
	if cap.headers.Get("X-Webhook-Signature-Previous") != "" {
		t.Fatal("no previous-signature header expected without rotation")
	}
	// Request headers in the audit record must carry the signature (but never the secret).
	if call.attempt.RequestHeaders["X-Webhook-Signature"] != sig {
		t.Fatalf("audit headers missing signature: %+v", call.attempt.RequestHeaders)
	}
	for k, v := range call.attempt.RequestHeaders {
		if strings.Contains(v, "whsec_plain") {
			t.Fatalf("secret leaked into audit header %s", k)
		}
	}
}

func TestDeliverEncryptedSecret(t *testing.T) {
	repo := &fakeRepo{}
	metrics := &fakeMetrics{}
	srv, cap := captureServer(t, func(w http.ResponseWriter, _ *http.Request, _ []byte) {
		w.WriteHeader(http.StatusNoContent)
	})
	repo.del = baseDelivery(srv.URL, encryptForTest(t, testKey, "whsec_encrypted"))

	d := newTestDeliverer(repo, metrics, nil, nil)
	if err := d.Deliver(context.Background(), "d1"); err != nil {
		t.Fatalf("Deliver: %v", err)
	}
	ts := fixedNow.Unix()
	if !Verify("whsec_encrypted", ts, cap.body, cap.headers.Get("X-Webhook-Signature")) {
		t.Fatal("signature does not verify with decrypted secret")
	}
	if len(repo.succeeded) != 1 {
		t.Fatalf("expected success, got %+v", repo)
	}
}

func TestDeliverPreviousSecretDualSignsDuringGraceWindow(t *testing.T) {
	run := func(t *testing.T, expiresAt time.Time, expectPrevious bool) {
		repo := &fakeRepo{}
		metrics := &fakeMetrics{}
		srv, cap := captureServer(t, func(w http.ResponseWriter, _ *http.Request, _ []byte) {
			w.WriteHeader(http.StatusOK)
		})
		del := baseDelivery(srv.URL, "whsec_new")
		del.PreviousSecret = "whsec_old"
		del.PreviousSecretExpiresAt = &expiresAt
		repo.del = del

		d := newTestDeliverer(repo, metrics, nil, nil)
		if err := d.Deliver(context.Background(), "d1"); err != nil {
			t.Fatalf("Deliver: %v", err)
		}
		ts := fixedNow.Unix()
		if !Verify("whsec_new", ts, cap.body, cap.headers.Get("X-Webhook-Signature")) {
			t.Fatal("new-secret signature invalid")
		}
		prev := cap.headers.Get("X-Webhook-Signature-Previous")
		if expectPrevious {
			if !Verify("whsec_old", ts, cap.body, prev) {
				t.Fatal("previous-secret signature missing or invalid inside grace window")
			}
		} else if prev != "" {
			t.Fatal("previous-secret signature must not be sent after grace window expiry")
		}
	}

	t.Run("inside window", func(t *testing.T) {
		run(t, fixedNow.Add(time.Hour), true)
	})
	t.Run("expired window", func(t *testing.T) {
		run(t, fixedNow.Add(-time.Second), false)
	})
}

func TestDeliverRetryOn5xx(t *testing.T) {
	repo := &fakeRepo{}
	metrics := &fakeMetrics{}
	srv, _ := captureServer(t, func(w http.ResponseWriter, _ *http.Request, _ []byte) {
		w.WriteHeader(http.StatusInternalServerError)
		_, _ = w.Write([]byte("boom"))
	})
	repo.del = baseDelivery(srv.URL, "whsec_plain")

	d := newTestDeliverer(repo, metrics, nil, []time.Duration{time.Minute})
	if err := d.Deliver(context.Background(), "d1"); err != nil {
		t.Fatalf("Deliver: %v", err)
	}
	if metrics.onlyOutcome(t) != "server_error" {
		t.Fatalf("outcome = %q", metrics.outcomes[0])
	}
	if len(repo.retries) != 1 || len(repo.succeeded) != 0 || len(repo.deads) != 0 {
		t.Fatalf("unexpected calls: retries=%d succeeded=%d deads=%d", len(repo.retries), len(repo.succeeded), len(repo.deads))
	}
	r := repo.retries[0]
	if r.statusCode == nil || *r.statusCode != 500 {
		t.Fatalf("statusCode = %v", r.statusCode)
	}
	if r.attempt.AttemptNumber != 1 || !strings.HasPrefix(r.attempt.Error, "http_500") {
		t.Fatalf("attempt = %+v", r.attempt)
	}
	if r.attempt.ResponseBody != "boom" {
		t.Fatalf("response body audit = %q", r.attempt.ResponseBody)
	}
	delay := r.nextAttemptAt.Sub(fixedNow)
	if delay < 48*time.Second || delay > 72*time.Second {
		t.Fatalf("nextAttemptAt delay = %s, want ~1m ±20%%", delay)
	}
}

func TestDeliverRetryable4xx(t *testing.T) {
	for _, status := range []int{http.StatusRequestTimeout, http.StatusTooManyRequests} {
		t.Run(strconv.Itoa(status), func(t *testing.T) {
			repo := &fakeRepo{}
			metrics := &fakeMetrics{}
			srv, _ := captureServer(t, func(w http.ResponseWriter, _ *http.Request, _ []byte) {
				w.WriteHeader(status)
			})
			repo.del = baseDelivery(srv.URL, "whsec_plain")
			d := newTestDeliverer(repo, metrics, nil, []time.Duration{time.Minute})
			if err := d.Deliver(context.Background(), "d1"); err != nil {
				t.Fatalf("Deliver: %v", err)
			}
			if metrics.onlyOutcome(t) != "retryable_4xx" {
				t.Fatalf("outcome = %q", metrics.outcomes[0])
			}
			if len(repo.retries) != 1 || len(repo.deads) != 0 {
				t.Fatalf("expected one retry, got retries=%d deads=%d", len(repo.retries), len(repo.deads))
			}
		})
	}
}

func TestDeliverOther4xxIsTerminal(t *testing.T) {
	for _, status := range []int{400, 401, 403, 404, 410, 422} {
		t.Run(strconv.Itoa(status), func(t *testing.T) {
			repo := &fakeRepo{}
			metrics := &fakeMetrics{}
			srv, _ := captureServer(t, func(w http.ResponseWriter, _ *http.Request, _ []byte) {
				w.WriteHeader(status)
			})
			repo.del = baseDelivery(srv.URL, "whsec_plain")
			d := newTestDeliverer(repo, metrics, nil, []time.Duration{time.Minute})
			if err := d.Deliver(context.Background(), "d1"); err != nil {
				t.Fatalf("Deliver: %v", err)
			}
			if metrics.onlyOutcome(t) != "terminal_4xx" {
				t.Fatalf("outcome = %q", metrics.outcomes[0])
			}
			if len(repo.retries) != 0 || len(repo.deads) != 1 {
				t.Fatalf("expected dead immediately, got retries=%d deads=%d", len(repo.retries), len(repo.deads))
			}
			dead := repo.deads[0]
			if dead.reason != "http_"+strconv.Itoa(status) {
				t.Fatalf("reason = %q", dead.reason)
			}
			if dead.statusCode == nil || *dead.statusCode != status {
				t.Fatalf("statusCode = %v", dead.statusCode)
			}
			if dead.attempt.AttemptNumber != 1 || dead.attempt.ResponseStatus == nil || *dead.attempt.ResponseStatus != status {
				t.Fatalf("attempt = %+v", dead.attempt)
			}
		})
	}
}

func TestDeliverDeadAfterMaxAttempts(t *testing.T) {
	repo := &fakeRepo{}
	metrics := &fakeMetrics{}
	srv, _ := captureServer(t, func(w http.ResponseWriter, _ *http.Request, _ []byte) {
		w.WriteHeader(http.StatusBadGateway)
	})
	del := baseDelivery(srv.URL, "whsec_plain")
	del.AttemptCount = 6 // this attempt is #7
	repo.del = del

	d := newTestDeliverer(repo, metrics, nil, nil)
	if err := d.Deliver(context.Background(), "d1"); err != nil {
		t.Fatalf("Deliver: %v", err)
	}
	if len(repo.retries) != 0 || len(repo.deads) != 1 {
		t.Fatalf("expected dead after 7th attempt, got retries=%d deads=%d", len(repo.retries), len(repo.deads))
	}
	dead := repo.deads[0]
	if dead.attempt.AttemptNumber != 7 {
		t.Fatalf("attempt number = %d, want 7", dead.attempt.AttemptNumber)
	}
	if !strings.HasPrefix(dead.reason, "http_502") {
		t.Fatalf("reason = %q", dead.reason)
	}
}

func TestDeliverSSRFBlockedTerminatesImmediately(t *testing.T) {
	repo := &fakeRepo{}
	metrics := &fakeMetrics{}
	repo.del = baseDelivery("http://169.254.169.254/latest/meta-data/", "whsec_plain")

	d := newTestDeliverer(repo, metrics, nil, nil)
	if err := d.Deliver(context.Background(), "d1"); err != nil {
		t.Fatalf("Deliver: %v", err)
	}
	if metrics.onlyOutcome(t) != "ssrf_rejected" {
		t.Fatalf("outcome = %q", metrics.outcomes[0])
	}
	if len(repo.deads) != 1 || len(repo.retries) != 0 || len(repo.succeeded) != 0 {
		t.Fatalf("expected immediate dead, got deads=%d retries=%d succeeded=%d", len(repo.deads), len(repo.retries), len(repo.succeeded))
	}
	dead := repo.deads[0]
	if dead.reason != "ssrf_rejected" {
		t.Fatalf("reason = %q", dead.reason)
	}
	if !strings.Contains(dead.attempt.Error, "ssrf_blocked") {
		t.Fatalf("attempt error = %q", dead.attempt.Error)
	}
	if dead.attempt.RequestHeaders == nil {
		t.Fatal("audit headers must be a non-nil map")
	}
	if dead.statusCode != nil {
		t.Fatalf("no HTTP status expected, got %v", *dead.statusCode)
	}
}

func TestDeliverSecretDecryptFailureTerminates(t *testing.T) {
	repo := &fakeRepo{}
	metrics := &fakeMetrics{}
	// Valid ciphertext, but the deliverer is configured with a different key.
	enc := encryptForTest(t, testKey, "whsec_secret")
	repo.del = baseDelivery("https://93.184.216.34/hook", enc)

	d := NewDeliverer(Config{
		Repo:                  repo,
		Metrics:               metrics,
		Log:                   discardLogger(),
		SecretsKey:            "ZmZmZmZmZmZmZmZmZmZmZmZmZmZmZmZmZmZmZmZmZmY=",
		AllowPrivateEndpoints: true,
		MaxAttempts:           7,
		Now:                   func() time.Time { return fixedNow },
	})
	if err := d.Deliver(context.Background(), "d1"); err != nil {
		t.Fatalf("Deliver: %v", err)
	}
	if metrics.onlyOutcome(t) != "secret_decrypt_failed" {
		t.Fatalf("outcome = %q", metrics.outcomes[0])
	}
	if len(repo.deads) != 1 || repo.deads[0].reason != "secret_decrypt_failed" {
		t.Fatalf("expected dead with secret_decrypt_failed, got %+v", repo.deads)
	}
}

func TestDeliverNetworkErrorSchedulesRetry(t *testing.T) {
	// Grab a local port, then close the listener so connections are refused.
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {}))
	url := srv.URL
	srv.Close()

	repo := &fakeRepo{}
	metrics := &fakeMetrics{}
	repo.del = baseDelivery(url, "whsec_plain")

	client := NewSSRFSafeClient(500*time.Millisecond, true)
	d := newTestDeliverer(repo, metrics, client, []time.Duration{30 * time.Second})
	if err := d.Deliver(context.Background(), "d1"); err != nil {
		t.Fatalf("Deliver: %v", err)
	}
	if metrics.onlyOutcome(t) != "network_error" {
		t.Fatalf("outcome = %q", metrics.outcomes[0])
	}
	if len(repo.retries) != 1 || len(repo.deads) != 0 {
		t.Fatalf("expected retry, got retries=%d deads=%d", len(repo.retries), len(repo.deads))
	}
	r := repo.retries[0]
	if r.statusCode != nil {
		t.Fatalf("statusCode = %v, want nil", *r.statusCode)
	}
	if !strings.HasPrefix(r.attempt.Error, "network_error") {
		t.Fatalf("attempt error = %q", r.attempt.Error)
	}
	if len(r.attempt.RequestHeaders) == 0 {
		t.Fatal("expected request headers to be audited even on network errors")
	}
}

func TestDeliverSkipsTerminalDeliveries(t *testing.T) {
	for _, status := range []string{"succeeded", "dead"} {
		t.Run(status, func(t *testing.T) {
			httpCalls := 0
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				httpCalls++
			}))
			defer srv.Close()

			repo := &fakeRepo{}
			metrics := &fakeMetrics{}
			del := baseDelivery(srv.URL, "whsec_plain")
			del.Status = status
			repo.del = del

			d := newTestDeliverer(repo, metrics, nil, nil)
			if err := d.Deliver(context.Background(), "d1"); err != nil {
				t.Fatalf("Deliver: %v", err)
			}
			if httpCalls != 0 {
				t.Fatalf("terminal delivery was sent over HTTP %d times", httpCalls)
			}
			if len(repo.succeeded)+len(repo.retries)+len(repo.deads) != 0 {
				t.Fatalf("terminal delivery must not write outcomes: %+v", repo)
			}
			if len(metrics.outcomes) != 0 {
				t.Fatalf("terminal delivery must not record metrics: %v", metrics.outcomes)
			}
		})
	}
}

func TestDeliverResponseBodyIsBounded(t *testing.T) {
	repo := &fakeRepo{}
	metrics := &fakeMetrics{}
	srv, _ := captureServer(t, func(w http.ResponseWriter, _ *http.Request, _ []byte) {
		w.WriteHeader(http.StatusInternalServerError)
		_, _ = w.Write([]byte(strings.Repeat("a", 10_000)))
	})
	repo.del = baseDelivery(srv.URL, "whsec_plain")

	d := newTestDeliverer(repo, metrics, nil, []time.Duration{time.Minute})
	if err := d.Deliver(context.Background(), "d1"); err != nil {
		t.Fatalf("Deliver: %v", err)
	}
	if got := len(repo.retries[0].attempt.ResponseBody); got != maxResponseBodyBytes {
		t.Fatalf("response body audit length = %d, want %d", got, maxResponseBodyBytes)
	}
}

func TestDeliverReturnsGetDeliveryError(t *testing.T) {
	repo := &fakeRepo{getErr: errors.New("db down")}
	d := newTestDeliverer(repo, &fakeMetrics{}, nil, nil)
	if err := d.Deliver(context.Background(), "d1"); err == nil {
		t.Fatal("expected GetDelivery error to propagate")
	}
}

func TestDeliverMissingDeliveryReturnsNotFound(t *testing.T) {
	repo := &fakeRepo{}
	d := newTestDeliverer(repo, &fakeMetrics{}, nil, nil)
	if err := d.Deliver(context.Background(), "d1"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("err = %v, want ErrNotFound", err)
	}
}
