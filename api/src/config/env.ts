import { z } from 'zod';

/**
 * Development-only fallback key (base64 of "0123456789abcdef0123456789abcdef").
 * It MUST match the fallback in worker/internal/config/config.go.
 * Production refuses to boot without an explicit SECRETS_KEY.
 */
export const DEV_SECRETS_KEY = 'MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=';

const EnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().max(65535).default(3000),
  HOST: z.string().default('0.0.0.0'),
  LOG_LEVEL: z
    .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
    .default('info'),
  DATABASE_URL: z.string().min(1).default('postgres://relay:relay@localhost:5432/relay'),
  REDIS_URL: z.string().min(1).default('redis://localhost:6379'),
  ADMIN_TOKEN: z.string().min(1).optional(),
  SECRETS_KEY: z.string().min(1).optional(),
  // Dev/e2e escape hatch. Loopback + RFC1918 targets become allowed; cloud
  // metadata / link-local ranges stay blocked unconditionally.
  ALLOW_PRIVATE_ENDPOINTS: z
    .string()
    .optional()
    .transform((v) => v === 'true' || v === '1'),
  DB_POOL_MAX: z.coerce.number().int().positive().max(500).default(10),
});

export type Env = z.infer<typeof EnvSchema>;

function loadEnv(): Env {
  const parsed = EnvSchema.parse(process.env);
  if (parsed.NODE_ENV === 'production' && !parsed.SECRETS_KEY) {
    throw new Error('SECRETS_KEY is required in production (base64-encoded 32 bytes)');
  }
  return parsed;
}

export const env: Env = loadEnv();

export function secretsKey(): string {
  return env.SECRETS_KEY ?? DEV_SECRETS_KEY;
}
