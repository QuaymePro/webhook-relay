import { badRequest } from './errors';

export const MAX_IDEMPOTENCY_KEY_LENGTH = 200;

/**
 * Normalizes the Idempotency-Key header. Empty/absent -> undefined (non-idempotent
 * ingest). Oversized keys are rejected rather than silently truncated.
 */
export function normalizeIdempotencyKey(raw: unknown): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (typeof value !== 'string') return undefined;
  const key = value.trim();
  if (key.length === 0) return undefined;
  if (key.length > MAX_IDEMPOTENCY_KEY_LENGTH) {
    throw badRequest(
      'invalid_idempotency_key',
      `Idempotency-Key must be at most ${MAX_IDEMPOTENCY_KEY_LENGTH} characters`,
    );
  }
  // Printable ASCII only; keeps keys safe for logs and DB indexes.
  // eslint-disable-next-line no-control-regex
  if (!/^[\x20-\x7E]+$/.test(key)) {
    throw badRequest('invalid_idempotency_key', 'Idempotency-Key must be printable ASCII');
  }
  return key;
}
