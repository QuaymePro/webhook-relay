import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { secretsKey } from '../config/env';

const PREFIX = 'enc:v1:';
const ALGORITHM = 'aes-256-gcm';
const IV_BYTES = 12;

export function decodeSecretsKey(keyBase64: string): Buffer {
  const key = Buffer.from(keyBase64, 'base64');
  if (key.length !== 32) {
    throw new Error('SECRETS_KEY must decode to exactly 32 bytes (base64)');
  }
  return key;
}

/**
 * Envelope-free app-level encryption for endpoint signing secrets.
 * Format: enc:v1:<iv b64>:<auth tag b64>:<ciphertext b64>
 * The Go worker understands the exact same format (delivery/crypto.go).
 */
export function encryptSecret(plaintext: string, keyBase64: string = secretsKey()): string {
  const key = decodeSecretsKey(keyBase64);
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv(ALGORITHM, key, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${PREFIX}${iv.toString('base64')}:${tag.toString('base64')}:${ciphertext.toString('base64')}`;
}

export function isEncrypted(value: string): boolean {
  return value.startsWith(PREFIX);
}

/**
 * Legacy/plaintext values are returned as-is so an operator can roll out
 * encryption without a big-bang migration. New writes are always encrypted.
 */
export function decryptSecret(value: string, keyBase64: string = secretsKey()): string {
  if (!isEncrypted(value)) return value;
  const key = decodeSecretsKey(keyBase64);
  const parts = value.slice(PREFIX.length).split(':');
  if (parts.length !== 3) throw new Error('malformed encrypted secret');
  const [ivB64, tagB64, ctB64] = parts;
  const iv = Buffer.from(ivB64, 'base64');
  const tag = Buffer.from(tagB64, 'base64');
  const ciphertext = Buffer.from(ctB64, 'base64');
  if (iv.length !== IV_BYTES || tag.length !== 16) throw new Error('malformed encrypted secret');
  const decipher = createDecipheriv(ALGORITHM, key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
}
