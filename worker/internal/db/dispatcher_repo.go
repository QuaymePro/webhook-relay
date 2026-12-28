package db

import (
	"context"
	"fmt"
	"time"

	"webhookrelay/worker/internal/dispatcher"
)

var _ dispatcher.Repo = (*Postgres)(nil)

// ClaimOutboxDeliveries is the concurrency-safe outbox claim:
//
//	WITH claimed AS (
//	    UPDATE outbox SET status = 'dispatched', dispatched_at = now()
//	    WHERE id IN (SELECT id FROM outbox WHERE status = 'pending'
//	                 ORDER BY id LIMIT $1 FOR UPDATE SKIP LOCKED)
//	    RETURNING event_id
//	)
//	UPDATE deliveries SET status = 'in_flight', next_attempt_at = now() + lease
//	WHERE event_id IN (SELECT event_id FROM claimed) AND status = 'pending'
//	RETURNING id, event_id, tenant_id
//
// FOR UPDATE SKIP LOCKED lets many dispatcher instances run concurrently
// without double-processing outbox rows. The delivery rows were created in the
// same transaction as the event (transactional outbox), so a crash between the
// event insert and this claim simply leaves them 'pending' for the next poll.
func (r *Postgres) ClaimOutboxDeliveries(ctx context.Context, limit int, lease time.Duration) ([]dispatcher.DeliveryRef, error) {
	if limit <= 0 {
		return nil, nil
	}
	const q = `
		WITH claimed AS (
			UPDATE outbox
			SET status = 'dispatched', dispatched_at = now()
			WHERE id IN (
				SELECT id FROM outbox
				WHERE status = 'pending'
				ORDER BY id
				LIMIT $1
				FOR UPDATE SKIP LOCKED
			)
			RETURNING event_id
		)
		UPDATE deliveries d
		SET status = 'in_flight',
		    next_attempt_at = now() + ($2 * interval '1 second')
		WHERE d.event_id IN (SELECT event_id FROM claimed)
		  AND d.status = 'pending'
		RETURNING d.id, d.event_id, d.tenant_id`

	rows, err := r.pool.Query(ctx, q, limit, lease.Seconds())
	if err != nil {
		return nil, fmt.Errorf("claim outbox: %w", err)
	}
	defer rows.Close()
	return scanRefs(rows)
}

// ClaimDueDeliveries leases deliveries that are ready for an attempt:
//   - pending/failed with next_attempt_at <= now() (initial dispatch or retry due)
//   - in_flight with next_attempt_at <= now() (the previous worker crashed or
//     the lease expired mid-attempt — at-least-once redelivery)
//
// SKIP LOCKED again makes concurrent dispatchers safe.
func (r *Postgres) ClaimDueDeliveries(ctx context.Context, limit int, lease time.Duration) ([]dispatcher.DeliveryRef, error) {
	if limit <= 0 {
		return nil, nil
	}
	const q = `
		UPDATE deliveries
		SET status = 'in_flight',
		    next_attempt_at = now() + ($2 * interval '1 second')
		WHERE id IN (
			SELECT id FROM deliveries
			WHERE (status IN ('pending', 'failed') AND next_attempt_at <= now())
			   OR (status = 'in_flight' AND next_attempt_at <= now())
			ORDER BY next_attempt_at
			LIMIT $1
			FOR UPDATE SKIP LOCKED
		)
		RETURNING id, event_id, tenant_id`

	rows, err := r.pool.Query(ctx, q, limit, lease.Seconds())
	if err != nil {
		return nil, fmt.Errorf("claim due deliveries: %w", err)
	}
	defer rows.Close()
	return scanRefs(rows)
}

// ReleaseLeases undoes a claim when enqueueing failed. The status returns to
// 'pending' (never attempted) or 'failed' (already attempted at least once) and
// the delivery becomes due immediately.
func (r *Postgres) ReleaseLeases(ctx context.Context, ids []string) error {
	if len(ids) == 0 {
		return nil
	}
	const q = `
		UPDATE deliveries
		SET status = CASE WHEN attempt_count > 0 THEN 'failed' ELSE 'pending' END,
		    next_attempt_at = now()
		WHERE id IN (SELECT unnest($1::text[])::uuid) AND status = 'in_flight'`
	if _, err := r.pool.Exec(ctx, q, ids); err != nil {
		return fmt.Errorf("release leases: %w", err)
	}
	return nil
}

// OutboxPendingAge returns the age of the oldest pending outbox row in seconds
// (0 when the outbox is empty). This powers webhook_outbox_age_seconds — the
// single most important "is the dispatcher falling behind?" signal.
func (r *Postgres) OutboxPendingAge(ctx context.Context) (time.Duration, error) {
	const q = `
		SELECT COALESCE(EXTRACT(EPOCH FROM (now() - MIN(created_at))), 0)::float8
		FROM outbox
		WHERE status = 'pending'`
	var seconds float64
	if err := r.pool.QueryRow(ctx, q).Scan(&seconds); err != nil {
		return 0, fmt.Errorf("outbox pending age: %w", err)
	}
	if seconds < 0 {
		seconds = 0
	}
	return time.Duration(seconds * float64(time.Second)), nil
}

type refRows interface {
	Next() bool
	Scan(dest ...any) error
	Err() error
}

func scanRefs(rows refRows) ([]dispatcher.DeliveryRef, error) {
	var refs []dispatcher.DeliveryRef
	for rows.Next() {
		var ref dispatcher.DeliveryRef
		if err := rows.Scan(&ref.ID, &ref.EventID, &ref.TenantID); err != nil {
			return nil, fmt.Errorf("scan delivery ref: %w", err)
		}
		refs = append(refs, ref)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("iterate delivery refs: %w", err)
	}
	return refs, nil
}
