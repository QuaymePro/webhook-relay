package db

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"

	"webhookrelay/worker/internal/delivery"
)

var _ delivery.Repo = (*Postgres)(nil)

// GetDelivery loads the delivery plus everything needed for one attempt:
// event payload/type and endpoint URL + (encrypted) secrets.
func (r *Postgres) GetDelivery(ctx context.Context, id string) (*delivery.Delivery, error) {
	const q = `
		SELECT d.id, d.event_id, d.endpoint_id, d.tenant_id, d.status, d.attempt_count,
		       e.type, e.payload, ep.url, ep.secret,
		       COALESCE(ep.previous_secret, ''), ep.previous_secret_expires_at,
		       e.created_at
		FROM deliveries d
		JOIN events e ON e.id = d.event_id
		JOIN endpoints ep ON ep.id = d.endpoint_id
		WHERE d.id = $1`

	var (
		d       delivery.Delivery
		expires pgtype.Timestamptz
	)
	err := r.pool.QueryRow(ctx, q, id).Scan(
		&d.ID, &d.EventID, &d.EndpointID, &d.TenantID, &d.Status, &d.AttemptCount,
		&d.EventType, &d.Payload, &d.EndpointURL, &d.Secret,
		&d.PreviousSecret, &expires,
		&d.EventCreatedAt,
	)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, delivery.ErrNotFound
	}
	if err != nil {
		return nil, fmt.Errorf("get delivery: %w", err)
	}
	if expires.Valid {
		t := expires.Time
		d.PreviousSecretExpiresAt = &t
	}
	return &d, nil
}

// MarkSucceeded atomically marks the delivery succeeded and appends the attempt.
func (r *Postgres) MarkSucceeded(ctx context.Context, deliveryID string, statusCode int, attempt delivery.Attempt) error {
	return r.withTx(ctx, func(tx pgx.Tx) error {
		tag, err := tx.Exec(ctx, `
			UPDATE deliveries
			SET status = 'succeeded',
			    attempt_count = $2,
			    last_status_code = $3,
			    last_error = NULL,
			    completed_at = now(),
			    next_attempt_at = now()
			WHERE id = $1`,
			deliveryID, attempt.AttemptNumber, statusCode,
		)
		if err != nil {
			return fmt.Errorf("update delivery: %w", err)
		}
		if tag.RowsAffected() == 0 {
			return delivery.ErrNotFound
		}
		return insertAttempt(ctx, tx, deliveryID, attempt)
	})
}

// MarkRetry atomically records the failed attempt and schedules the next one.
func (r *Postgres) MarkRetry(ctx context.Context, deliveryID string, statusCode *int, nextAttemptAt time.Time, attempt delivery.Attempt) error {
	return r.withTx(ctx, func(tx pgx.Tx) error {
		tag, err := tx.Exec(ctx, `
			UPDATE deliveries
			SET status = 'failed',
			    attempt_count = $2,
			    last_status_code = $3,
			    last_error = $4,
			    next_attempt_at = $5
			WHERE id = $1`,
			deliveryID, attempt.AttemptNumber, statusCode, attempt.Error, nextAttemptAt,
		)
		if err != nil {
			return fmt.Errorf("update delivery: %w", err)
		}
		if tag.RowsAffected() == 0 {
			return delivery.ErrNotFound
		}
		return insertAttempt(ctx, tx, deliveryID, attempt)
	})
}

// MarkDead atomically moves the delivery to the dead-letter state and records
// the final attempt. Dead deliveries remain inspectable and replayable.
func (r *Postgres) MarkDead(ctx context.Context, deliveryID string, statusCode *int, reason string, attempt delivery.Attempt) error {
	return r.withTx(ctx, func(tx pgx.Tx) error {
		tag, err := tx.Exec(ctx, `
			UPDATE deliveries
			SET status = 'dead',
			    attempt_count = $2,
			    last_status_code = $3,
			    last_error = $4,
			    completed_at = now(),
			    next_attempt_at = now()
			WHERE id = $1`,
			deliveryID, attempt.AttemptNumber, statusCode, reason,
		)
		if err != nil {
			return fmt.Errorf("update delivery: %w", err)
		}
		if tag.RowsAffected() == 0 {
			return delivery.ErrNotFound
		}
		return insertAttempt(ctx, tx, deliveryID, attempt)
	})
}

func (r *Postgres) withTx(ctx context.Context, fn func(tx pgx.Tx) error) error {
	tx, err := r.pool.Begin(ctx)
	if err != nil {
		return fmt.Errorf("begin tx: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()
	if err := fn(tx); err != nil {
		return err
	}
	if err := tx.Commit(ctx); err != nil {
		return fmt.Errorf("commit tx: %w", err)
	}
	return nil
}

func insertAttempt(ctx context.Context, tx pgx.Tx, deliveryID string, a delivery.Attempt) error {
	headers := a.RequestHeaders
	if headers == nil {
		headers = map[string]string{}
	}
	headersJSON, err := json.Marshal(headers)
	if err != nil {
		return fmt.Errorf("marshal request headers: %w", err)
	}
	_, err = tx.Exec(ctx, `
		INSERT INTO delivery_attempts
			(delivery_id, attempt_number, request_headers, response_status, response_body, duration_ms, error)
		VALUES ($1, $2, $3, $4, NULLIF($5, ''), $6, NULLIF($7, ''))`,
		deliveryID, a.AttemptNumber, headersJSON, a.ResponseStatus, a.ResponseBody, a.DurationMS, a.Error,
	)
	if err != nil {
		return fmt.Errorf("insert attempt: %w", err)
	}
	return nil
}
