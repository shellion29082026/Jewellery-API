import { readdir, readFile } from 'node:fs/promises';
import { pool } from './db.ts';

export async function migrate() {
  const c = await pool.connect(), dir = new URL('../sql/', import.meta.url);
  try {
    await c.query('SELECT pg_advisory_lock(8841)');
    await c.query('CREATE TABLE IF NOT EXISTS migrations (name text PRIMARY KEY, at timestamptz NOT NULL DEFAULT now())');
    const done = new Set((await c.query('SELECT name FROM migrations')).rows.map((r) => r.name));
    for (const f of (await readdir(dir)).filter((x) => x.endsWith('.sql')).sort()) {
      if (done.has(f)) continue;
      try { await c.query('BEGIN'); await c.query(await readFile(new URL(f, dir), 'utf8')); await c.query('INSERT INTO migrations (name) VALUES ($1)', [f]); await c.query('COMMIT'); console.log(`Applied ${f}`); } catch (e) { await c.query('ROLLBACK'); throw e; }
    }
  } finally { await c.query('SELECT pg_advisory_unlock(8841)'); c.release(); }
}
if (import.meta.main ?? process.argv[1]?.endsWith('migrate.ts')) { await migrate(); await pool.end(); }
