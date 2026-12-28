package queue

import (
	"context"
	"errors"
	"strings"
	"time"

	"github.com/redis/go-redis/v9"
)

const (
	// streamMaxLen bounds Redis memory: the stream is an ephemeral accelerator,
	// Postgres remains the durable source of truth.
	streamMaxLen = 100_000
	// stalePendingIdle is how long an un-acked consumer-group entry may sit
	// before another worker reclaims it (worker crashed between read and ack).
	stalePendingIdle = 30 * time.Second
)

// RedisQueue is the producer side: delivery IDs are XADDed to a Redis Stream.
type RedisQueue struct {
	client *redis.Client
	stream string
	group  string
}

func NewRedisQueue(client *redis.Client, stream, group string) *RedisQueue {
	return &RedisQueue{client: client, stream: stream, group: group}
}

// Enqueue appends a delivery ID to the stream (approx MAXLEN trimming).
func (q *RedisQueue) Enqueue(ctx context.Context, deliveryID string) error {
	return q.client.XAdd(ctx, &redis.XAddArgs{
		Stream: q.stream,
		MaxLen: streamMaxLen,
		Approx: true,
		Values: map[string]any{"delivery_id": deliveryID},
	}).Err()
}

// Depth returns the approximate stream length (maintained by Redis, O(1)).
func (q *RedisQueue) Depth(ctx context.Context) (int64, error) {
	return q.client.XLen(ctx, q.stream).Result()
}

// EnsureGroup creates the consumer group (and stream) if missing. Idempotent.
func (q *RedisQueue) EnsureGroup(ctx context.Context) error {
	err := q.client.XGroupCreateMkStream(ctx, q.stream, q.group, "0").Err()
	if err != nil && !isBusyGroup(err) {
		return err
	}
	return nil
}

// RedisConsumer is the consumer side. Consumer groups guarantee that each
// stream entry is delivered to exactly one worker process (horizontal scaling).
// Delivery itself is at-least-once: entries are acked on receipt and the
// Postgres lease is what recovers a crashed worker's in-flight delivery.
type RedisConsumer struct {
	client   *redis.Client
	stream   string
	group    string
	consumer string
}

func NewRedisConsumer(client *redis.Client, stream, group, consumer string) *RedisConsumer {
	return &RedisConsumer{client: client, stream: stream, group: group, consumer: consumer}
}

// EnsureGroup creates the consumer group (and stream) if missing. Idempotent.
func (c *RedisConsumer) EnsureGroup(ctx context.Context) error {
	err := c.client.XGroupCreateMkStream(ctx, c.stream, c.group, "0").Err()
	if err != nil && !isBusyGroup(err) {
		return err
	}
	return nil
}

// Read returns up to count delivery IDs. It first reclaims stale pending
// entries left behind by crashed consumers (XAUTOCLAIM), then blocks for up to
// `block` doing an XREADGROUP on ">".
func (c *RedisConsumer) Read(ctx context.Context, block time.Duration, count int64) ([]redis.XMessage, error) {
	if count <= 0 {
		count = 1
	}

	// 1. Reclaim entries that another consumer read but never acked.
	claimed, _, err := c.client.XAutoClaim(ctx, &redis.XAutoClaimArgs{
		Stream:   c.stream,
		Group:    c.group,
		Consumer: c.consumer,
		MinIdle:  stalePendingIdle,
		Start:    "0-0",
		Count:    count,
	}).Result()
	if err == nil && len(claimed) > 0 {
		return claimed, nil
	}
	// A missing group is surfaced on XREADGROUP below.
	if err != nil && !errors.Is(err, redis.Nil) && !isNoGroup(err) {
		return nil, err
	}

	// 2. Read new entries. Block=0 in go-redis means "block forever"; we pass a
	//    small non-zero duration so ctx cancellation is honored promptly.
	streams, err := c.client.XReadGroup(ctx, &redis.XReadGroupArgs{
		Group:    c.group,
		Consumer: c.consumer,
		Streams:  []string{c.stream, ">"},
		Count:    count,
		Block:    block,
	}).Result()
	if errors.Is(err, redis.Nil) {
		return nil, nil // no new entries within block window
	}
	if err != nil {
		return nil, err
	}
	var msgs []redis.XMessage
	for _, s := range streams {
		msgs = append(msgs, s.Messages...)
	}
	return msgs, nil
}

// Ack acknowledges entries. Called on receipt: the Postgres lease, not the
// Redis PEL, is the recovery mechanism for crashed workers.
func (c *RedisConsumer) Ack(ctx context.Context, ids ...string) error {
	if len(ids) == 0 {
		return nil
	}
	return c.client.XAck(ctx, c.stream, c.group, ids...).Err()
}

func isBusyGroup(err error) bool {
	return err != nil && strings.Contains(err.Error(), "BUSYGROUP")
}

func isNoGroup(err error) bool {
	return err != nil && strings.Contains(err.Error(), "NOGROUP")
}
