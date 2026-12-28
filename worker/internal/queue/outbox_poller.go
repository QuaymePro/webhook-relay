package queue

import (
	"context"
	"log/slog"
	"time"

	"github.com/jackc/pgx/v5"
)

// OutboxListener is a low-latency accelerator: it holds a dedicated Postgres
// connection, LISTENs on the `outbox` channel and pokes a buffered channel
// whenever the API emits pg_notify('outbox', event_id) after committing.
//
// It is strictly best-effort. The dispatcher's ticker poller is the safety net
// if a NOTIFY is lost or this connection drops; Run reconnects forever until ctx
// is canceled.
type OutboxListener struct {
	databaseURL string
	log         *slog.Logger
	poke        chan struct{}
}

func NewOutboxListener(databaseURL string, log *slog.Logger) *OutboxListener {
	if log == nil {
		log = slog.Default()
	}
	return &OutboxListener{
		databaseURL: databaseURL,
		log:         log,
		poke:        make(chan struct{}, 1),
	}
}

// Notifications returns a channel that receives a value when an outbox NOTIFY
// arrives. Multiple notifications may coalesce into one poke.
func (l *OutboxListener) Notifications() <-chan struct{} {
	return l.poke
}

// Run blocks until ctx is canceled, reconnecting with a 1s backoff on errors.
func (l *OutboxListener) Run(ctx context.Context) {
	for ctx.Err() == nil {
		err := l.listenOnce(ctx)
		if ctx.Err() != nil {
			return
		}
		l.log.Warn("outbox_listener_disconnected", "err", err)
		select {
		case <-ctx.Done():
			return
		case <-time.After(time.Second):
		}
	}
}

func (l *OutboxListener) listenOnce(ctx context.Context) error {
	conn, err := pgx.Connect(ctx, l.databaseURL)
	if err != nil {
		return err
	}
	defer func() {
		closeCtx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		_ = conn.Close(closeCtx)
	}()

	if _, err := conn.Exec(ctx, "LISTEN outbox"); err != nil {
		return err
	}
	l.log.Info("outbox_listener_started")

	for {
		notification, err := conn.WaitForNotification(ctx)
		if err != nil {
			return err
		}
		if notification != nil {
			select {
			case l.poke <- struct{}{}:
			default: // a poke is already pending; coalesce
			}
		}
	}
}
