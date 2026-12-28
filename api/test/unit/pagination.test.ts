import { describe, expect, it } from 'vitest';
import {
  DEFAULT_PAGE_LIMIT,
  MAX_PAGE_LIMIT,
  decodeCursor,
  encodeCursor,
  parseLimit,
} from '../../src/lib/pagination';

describe('cursor pagination', () => {
  const id = '0b6f5b0e-6a0f-4c1e-9a3e-1f2d3c4b5a69';
  const createdAt = new Date('2026-01-02T03:04:05.678Z');

  it('round-trips a cursor', () => {
    const encoded = encodeCursor(createdAt, id);
    expect(encoded).not.toContain('|');
    const decoded = decodeCursor(encoded);
    expect(decoded.id).toBe(id);
    expect(decoded.createdAt.toISOString()).toBe(createdAt.toISOString());
  });

  it.each(['', 'not-a-cursor', Buffer.from('no-separator').toString('base64url'), Buffer.from('2026-01-02T00:00:00Z|not-a-uuid').toString('base64url'), Buffer.from('garbage|0b6f5b0e-6a0f-4c1e-9a3e-1f2d3c4b5a69').toString('base64url')])(
    'rejects malformed cursor %j',
    (raw) => {
      expect(() => decodeCursor(raw)).toThrowError(
        expect.objectContaining({ statusCode: 400, code: 'invalid_cursor' }),
      );
    },
  );
});

describe('parseLimit', () => {
  it('defaults when absent', () => {
    expect(parseLimit(undefined)).toBe(DEFAULT_PAGE_LIMIT);
    expect(parseLimit('')).toBe(DEFAULT_PAGE_LIMIT);
  });

  it('parses valid limits', () => {
    expect(parseLimit('25')).toBe(25);
    expect(parseLimit('1')).toBe(1);
  });

  it('clamps to the maximum', () => {
    expect(parseLimit('10000')).toBe(MAX_PAGE_LIMIT);
  });

  it.each(['0', '-1', 'abc', '1.5'])('rejects invalid limit %j', (raw) => {
    expect(() => parseLimit(raw)).toThrowError(
      expect.objectContaining({ statusCode: 400, code: 'invalid_limit' }),
    );
  });
});
