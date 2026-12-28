import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { API_KEY_PREFIX, generateApiKey, hashApiKey } from '../../src/modules/auth/api-keys';

describe('API key helpers', () => {
  it('hashes with SHA-256 hex', () => {
    expect(hashApiKey('abc')).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
    expect(hashApiKey('abc')).toBe(createHash('sha256').update('abc').digest('hex'));
  });

  it('generates prefixed, high-entropy keys with a display prefix', () => {
    const generated = generateApiKey();
    expect(generated.key.startsWith(API_KEY_PREFIX)).toBe(true);
    expect(generated.keyPrefix).toBe(generated.key.slice(0, 13));
    expect(generated.keyPrefix.startsWith(API_KEY_PREFIX)).toBe(true);
    expect(generated.keyHash).toBe(hashApiKey(generated.key));
    expect(generated.keyHash).toMatch(/^[0-9a-f]{64}$/);
    // The plaintext key must never be recoverable from stored fields.
    expect(generated.keyHash).not.toContain(generated.key);
    expect(generated.keyPrefix).not.toBe(generated.key);
  });

  it('generates unique keys', () => {
    const keys = new Set<string>();
    const hashes = new Set<string>();
    for (let i = 0; i < 100; i++) {
      const k = generateApiKey();
      keys.add(k.key);
      hashes.add(k.keyHash);
    }
    expect(keys.size).toBe(100);
    expect(hashes.size).toBe(100);
  });
});
