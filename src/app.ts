// The start file. Vercel finds it by its name and by the import of fastify, so keep both.
import 'fastify';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { buildApp } from './build-app.ts';
import { config, serverless } from './config.ts';
import { pool } from './db.ts';
import { startJobs } from './jobs.ts';

const app = await buildApp({ log: true });
await app.ready();

/** Vercel calls this for each request and needs it to be the default export. */
export default function handler(req: IncomingMessage, res: ServerResponse) { app.routing(req, res); }

// Anywhere else this is an ordinary server that stays on.
if (!serverless) {
  const stop = config.runJobs ? startJobs() : () => {};
  await app.listen({ port: config.port, host: '0.0.0.0' });
  for (const s of ['SIGINT', 'SIGTERM'] as const) process.once(s, async () => { stop(); await app.close(); await pool.end(); process.exit(0); });
}
