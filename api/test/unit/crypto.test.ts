import { describe, expect, it } from 'vitest';
import {
  decodeSecretsKey,
  decryptSecret,
  encryptSecret,
  isEncrypted,
} from '../../src/lib/crypto';

// base64 of "0123456789abcdef0123456789abcdef" (same bytes as the Go test key).
const KEY = 'MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=';
const OTHER_KEY = Buffer.from('ffffffffffffffffffffffffffffffff').toString('base64');

describe('secret encryption', () => {
  it('round-trips a signing secret', () => {
    const plaintext = 'whsec_0123456789abcdef';
    const encrypted = encryptSecret(plaintext, KEY);
    expect(encrypted.startsWith('enc:v1:')).toBe(true);
    expect(isEncrypted(encrypted)).toBe(true);
    expect(encrypted).not.toContain(plaintext);
    expect(encrypted.split(':').length).toBe(5);
    expect(decryptSecret(encrypted, KEY)).toBe(plaintext);
  });

  it('uses a fresh random IV per encryption', () => {
    const a = encryptSecret('whsec_same', KEY);
    const b = encryptSecret('whsec_same', KEY);
    expect(a).not.toBe(b);
    expect(decryptSecret(a, KEY)).toBe('whsec_same');
    expect(decryptSecret(b, KEY)).toBe('whsec_same');
  });

  it('rejects tampered ciphertext (GCM authentication)', () => {
    const encrypted = encryptSecret('whsec_secret', KEY);
    const parts = encrypted.slice('enc:v1:'.length).split(':');
    const ct = Buffer.from(parts[2], 'base64');
    ct[0] ^= 0xff;
    const tampered = `enc:v1:${parts[0]}:${parts[1]}:${ct.toString('base64')}`;
    expect(() => decryptSecret(tampered, KEY)).toThrow();
  });

  it('rejects decryption with the wrong key', () => {
    const encrypted = encryptSecret('whsec_secret', KEY);
    expect(() => decryptSecret(encrypted, OTHER_KEY)).toThrow();
  });

  it('passes legacy plaintext through unchanged', () => {
    expect(isEncrypted('whsec_legacy')).toBe(false);
    expect(decryptSecret('whsec_legacy', KEY)).toBe('whsec_legacy');
  });

  it('rejects malformed ciphertext', () => {
    expect(() => decryptSecret('enc:v1:only-one-part', KEY)).toThrow();
    expect(() => decryptSecret('enc:v1:YQ==:Yg==:Yw==', KEY)).toThrow();
  });

  it('validates key length', () => {
    expect(decodeSecretsKey(KEY).length).toBe(32);
    expect(() => decodeSecretsKey('c2hvcnQ=')).toThrow(/32 bytes/);
    expect(() => encryptSecret('x', 'c2hvcnQ=')).toThrow(/32 bytes/);
  });
});
