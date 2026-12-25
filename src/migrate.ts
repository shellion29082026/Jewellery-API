import { readdir, readFile } from 'node:fs/promises';
import { pool } from './db.ts';

export async function migrate() {
  const c = await pool.connect(), dir = new URL('../sql/', import.meta.url);
  try {
    await c.query('BEGIN');
    await c.query('SELECT pg_advisory_xact_lock(8841)');
    await c.query('CREATE TABLE IF NOT EXISTS migrations (name text PRIMARY KEY, at timestamptz NOT NULL DEFAULT now())');
    const done = new Set((await c.query('SELECT name FROM migrations')).rows.map((r) => r.name));
    for (const f of (await readdir(dir)).filter((x) => x.endsWith('.sql')).sort()) {
      if (done.has(f)) continue;
      await c.query(await readFile(new URL(f, dir), 'utf8')); await c.query('INSERT INTO migrations (name) VALUES ($1)', [f]); console.log(`Applied ${f}`);
    }
    await c.query('COMMIT');
  } catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; } finally { c.release(); }
}
if (import.meta.main ?? process.argv[1]?.endsWith('migrate.ts')) {
  if (process.env.VERCEL && !process.env.DATABASE_URL) throw new Error('Add DATABASE_URL under Settings, Environment Variables in Vercel, then deploy again');
  await migrate(); await pool.end();
}
