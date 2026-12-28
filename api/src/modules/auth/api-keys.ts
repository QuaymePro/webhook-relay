import { createHash, randomBytes } from 'node:crypto';

export const API_KEY_PREFIX = 'whr_live_';
const KEY_PREFIX_DISPLAY_LENGTH = 13; // e.g. "whr_live_ab12"

export interface GeneratedApiKey {
  key: string;
  keyHash: string;
  keyPrefix: string;
}

/** Generates a high-entropy API key. Only the hash + short display prefix are persisted. */
export function generateApiKey(): GeneratedApiKey {
  const key = `${API_KEY_PREFIX}${randomBytes(24).toString('base64url')}`;
  return {
    key,
    keyHash: hashApiKey(key),
    keyPrefix: key.slice(0, KEY_PREFIX_DISPLAY_LENGTH),
  };
}

/** API keys are stored as SHA-256 hex digests (they are 192-bit random tokens, not passwords). */
export function hashApiKey(key: string): string {
  return createHash('sha256').update(key, 'utf8').digest('hex');
}
