// Vercel finds the start file by this import. Keep it, and keep other files here from being named app.ts or index.ts.
import 'fastify';
import { buildApp } from './build-app.ts';
import { config, serverless } from './config.ts';
import { pool } from './db.ts';
import { startJobs } from './jobs.ts';

const app = await buildApp({ log: true });
const stop = config.runJobs && !serverless ? startJobs() : () => {};
await app.listen({ port: config.port, host: '0.0.0.0' });
for (const s of ['SIGINT', 'SIGTERM'] as const) process.once(s, async () => { stop(); await app.close(); await pool.end(); process.exit(0); });
