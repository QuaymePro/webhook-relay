import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { Pool } from 'pg';

const MIGRATIONS_DIR = path.join(__dirname, 'migrations');
const ADVISORY_LOCK_KEY = 727_001;

export interface MigrationResult {
  applied: string[];
  skipped: string[];
}

/**
 * Minimal, dependency-free forward-only migrator. Each .sql file runs in its
 * own transaction and is recorded in _migrations. Safe to run concurrently
 * (advisory lock) and idempotent.
 */
export async function runMigrations(pool: Pool, dir: string = MIGRATIONS_DIR): Promise<MigrationResult> {
  const files = readdirSync(dir)
    .filter((f) => f.endsWith('.sql'))
    .sort();

  const client = await pool.connect();
  const applied: string[] = [];
  const skipped: string[] = [];
  try {
    await client.query(`
      CREATE TABLE IF NOT EXISTS _migrations (
        name TEXT PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )
    `);
    await client.query('SELECT pg_advisory_lock($1)', [ADVISORY_LOCK_KEY]);
    try {
      const { rows } = await client.query<{ name: string }>('SELECT name FROM _migrations');
      const done = new Set(rows.map((r) => r.name));
      for (const file of files) {
        if (done.has(file)) {
          skipped.push(file);
          continue;
        }
        const sqlText = readFileSync(path.join(dir, file), 'utf8');
        await client.query('BEGIN');
        try {
          await client.query(sqlText);
          await client.query('INSERT INTO _migrations (name) VALUES ($1)', [file]);
          await client.query('COMMIT');
          applied.push(file);
        } catch (err) {
          await client.query('ROLLBACK');
          throw err;
        }
      }
    } finally {
      await client.query('SELECT pg_advisory_unlock($1)', [ADVISORY_LOCK_KEY]);
    }
  } finally {
    client.release();
  }
  return { applied, skipped };
}

async function main(): Promise<void> {
  // Load config lazily so importing runMigrations in tests does not require env.
  const { env } = await import('../config/env');
  const pool = new Pool({ connectionString: env.DATABASE_URL, max: 2 });
  try {
    const result = await runMigrations(pool);
    if (result.applied.length > 0) {
      console.log(`[migrate] applied: ${result.applied.join(', ')}`);
    }
    if (result.skipped.length > 0) {
      console.log(`[migrate] already applied: ${result.skipped.join(', ')}`);
    }
    if (result.applied.length === 0 && result.skipped.length === 0) {
      console.log('[migrate] no migration files found');
    }
  } finally {
    await pool.end();
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error('[migrate] failed:', err);
    process.exit(1);
  });
}
