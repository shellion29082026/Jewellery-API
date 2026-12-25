import pg from 'pg';
import { config, serverless } from './config.ts';

pg.types.setTypeParser(20, Number);    // bigint: paise stay far below 2^53
pg.types.setTypeParser(1700, Number);  // numeric
pg.types.setTypeParser(1082, (v) => v); // date, as YYYY-MM-DD
pg.types.setTypeParser(1182 as 1082, (v) => v.slice(1, -1).split(',').filter(Boolean) as unknown as string); // date[], the same

export const pool = new pg.Pool({ connectionString: config.databaseUrl, max: serverless ? 8 : 15, idleTimeoutMillis: 10_000, ssl: config.databaseSsl ? { rejectUnauthorized: true } : undefined,
  // Shared connection poolers, such as Neon's and Supabase's, refuse statement_timeout at sign-in.
  ...(serverless ? { query_timeout: 15_000 } : { statement_timeout: 15_000 }) });
pool.on('error', (e) => console.error('Idle database connection failed:', e.message));

const camel = (k: string) => k.replace(/_([a-z0-9])/g, (_, c: string) => c.toUpperCase());
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Row = Record<string, any>;
export interface Db { q<T = Row>(sql: string, args?: unknown[]): Promise<T[]>; one<T = Row>(sql: string, args?: unknown[]): Promise<T | undefined> }

const wrap = (c: { query(sql: string, args?: unknown[]): Promise<pg.QueryResult> }): Db => {
  const q = async <T>(sql: string, args: unknown[] = []) => (await c.query(sql, args)).rows.map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [camel(k), v]))) as T[];
  return { q, one: async <T>(sql: string, args?: unknown[]) => (await q<T>(sql, args))[0] };
};
export const db: Db = wrap(pool);

/** Runs `work` in a transaction, retrying if PostgreSQL reports a deadlock. */
export async function tx<T>(work: (c: Db) => Promise<T>, tries = 3): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const out = await work(wrap(client));
    await client.query('COMMIT');
    return out;
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    if ((e as { code?: string }).code === '40P01' && tries > 1) return tx(work, tries - 1);
    throw e;
  } finally { client.release(); }
}
export const setting = async <T = Row>(key: string, c: Db = db) => (await c.one<{ value: T }>('SELECT value FROM settings WHERE key = $1', [key]))!.value;
export interface Timers { checkoutMin: number; respondMin: number; pickupHoldHours: number; returnDays: number; rateMaxHours: number }
