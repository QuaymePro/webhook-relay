package delivery

import (
	"context"
	"errors"
	"time"
)

// ErrNotFound is returned by Repo.GetDelivery when the delivery row is gone.
var ErrNotFound = errors.New("delivery not found")

// Delivery is the denormalized view a worker needs to perform one attempt.
type Delivery struct {
	ID                      string
	EventID                 string
	EndpointID              string
	TenantID                string
	Status                  string
	AttemptCount            int
	EventType               string
	Payload                 []byte
	EndpointURL             string
	Secret                  string // encrypted (`enc:v1:...`) or legacy plaintext
	PreviousSecret          string
	PreviousSecretExpiresAt *time.Time
	EventCreatedAt          time.Time
}

// Attempt is the audit record written to delivery_attempts for every attempt.
type Attempt struct {
	AttemptNumber  int
	RequestHeaders map[string]string
	ResponseStatus *int
	ResponseBody   string
	DurationMS     int
	Error          string
}

// Repo is the persistence boundary used by the Deliverer. Each terminal or
// retry transition must atomically update `deliveries` and append to
// `delivery_attempts` in the same transaction.
type Repo interface {
	GetDelivery(ctx context.Context, id string) (*Delivery, error)
	MarkSucceeded(ctx context.Context, deliveryID string, statusCode int, attempt Attempt) error
	MarkRetry(ctx context.Context, deliveryID string, statusCode *int, nextAttemptAt time.Time, attempt Attempt) error
	// MarkDead moves the delivery to the dead-letter state (visible, replayable).
	MarkDead(ctx context.Context, deliveryID string, statusCode *int, reason string, attempt Attempt) error
}
