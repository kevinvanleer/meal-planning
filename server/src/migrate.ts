import { readdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import type { Pool } from 'pg';
import { pool } from './db.ts';

const MIGRATIONS_DIR = new URL('../../db/migrations/', import.meta.url);
const ADVISORY_LOCK_KEY = 727_001;

export async function migrate(target: Pool): Promise<string[]> {
  const client = await target.connect();
  try {
    await client.query('SELECT pg_advisory_lock($1)', [ADVISORY_LOCK_KEY]);
    await client.query(
      `CREATE TABLE IF NOT EXISTS schema_migrations (
         filename TEXT PRIMARY KEY,
         applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
       )`,
    );
    const { rows } = await client.query<{ filename: string }>('SELECT filename FROM schema_migrations');
    const applied = new Set(rows.map((row) => row.filename));
    const pending = (await readdir(MIGRATIONS_DIR))
      .filter((filename) => filename.endsWith('.sql') && !applied.has(filename))
      .sort();
    for (const filename of pending) {
      const sql = await readFile(new URL(filename, MIGRATIONS_DIR), 'utf8');
      await client.query('BEGIN');
      await client.query(sql);
      await client.query('INSERT INTO schema_migrations (filename) VALUES ($1)', [filename]);
      await client.query('COMMIT');
    }
    return pending;
  } finally {
    client.release(true);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const applied = await migrate(pool);
  console.log(applied.length > 0 ? `applied ${applied.join(', ')}` : 'nothing to apply');
  await pool.end();
}
