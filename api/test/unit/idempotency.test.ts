import { describe, expect, it } from 'vitest';
import { normalizeIdempotencyKey } from '../../src/lib/idempotency';

describe('normalizeIdempotencyKey', () => {
  it('returns undefined for absent/empty values', () => {
    expect(normalizeIdempotencyKey(undefined)).toBeUndefined();
    expect(normalizeIdempotencyKey(null)).toBeUndefined();
    expect(normalizeIdempotencyKey('')).toBeUndefined();
    expect(normalizeIdempotencyKey('   ')).toBeUndefined();
    expect(normalizeIdempotencyKey([])).toBeUndefined();
  });

  it('trims and returns a valid key', () => {
    expect(normalizeIdempotencyKey('  k-123  ')).toBe('k-123');
    expect(normalizeIdempotencyKey('k-123')).toBe('k-123');
  });

  it('accepts the first value when the header repeats', () => {
    expect(normalizeIdempotencyKey(['first', 'second'])).toBe('first');
  });

  it('accepts keys up to 200 chars', () => {
    const key = 'k'.repeat(200);
    expect(normalizeIdempotencyKey(key)).toBe(key);
  });

  it('rejects overlong keys instead of truncating', () => {
    expect(() => normalizeIdempotencyKey('k'.repeat(201))).toThrowError(
      expect.objectContaining({ statusCode: 400, code: 'invalid_idempotency_key' }),
    );
  });

  it('rejects non-printable-ASCII keys', () => {
    expect(() => normalizeIdempotencyKey('key-\u0000-null')).toThrowError(
      expect.objectContaining({ code: 'invalid_idempotency_key' }),
    );
    expect(() => normalizeIdempotencyKey('clé-é')).toThrowError(
      expect.objectContaining({ code: 'invalid_idempotency_key' }),
    );
  });

  it('ignores non-string values', () => {
    expect(normalizeIdempotencyKey(123)).toBeUndefined();
    expect(normalizeIdempotencyKey({ a: 1 })).toBeUndefined();
  });
});
