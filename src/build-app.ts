import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import Fastify, { type FastifyError } from 'fastify';
import { config, production, serverless } from './config.ts';
import { db } from './db.ts';
import { ApiError } from './http.ts';
import { runAll, runIfDue } from './jobs.ts';
import { hash, same } from './secure.ts';
import admin from './routes/admin.ts';
import auth from './routes/auth.ts';
import customer from './routes/customer.ts';
import files from './routes/files.ts';
import shared from './routes/shared.ts';
import vendor from './routes/vendor.ts';

export async function buildApp(opts: { log?: boolean; limits?: boolean } = {}) {
  const app = Fastify({ trustProxy: config.trustProxy, bodyLimit: 256 * 1024, logger: opts.log ? { redact: ['req.headers.authorization', 'req.headers["x-signature"]'] } : false });
  await app.register(helmet, { contentSecurityPolicy: false });
  await app.register(cors, { origin: config.corsOrigins, methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'], maxAge: 7200 }); // Browsers ask permission once per address, not every time
  // Many phones share one address on Indian mobile networks, so signed-in people are counted by token.
  if (opts.limits !== false) await app.register(rateLimit, { max: config.requestsPerMinute, timeWindow: '1 minute', keyGenerator: (q) => q.headers.authorization ? hash(q.headers.authorization) : q.ip });
  if (!production) {
    await app.register(swagger, { openapi: { info: { title: 'Jewellery marketplace API', version: '0.1.0', description: 'Money is integer paise. Weight is integer milligrams. Sign in, then send the token as "Authorization: Bearer <token>".' }, components: { securitySchemes: { token: { type: 'http', scheme: 'bearer' } } } } });
    await app.register(swaggerUi, { routePrefix: '/docs' });
  }
  app.setErrorHandler((e: FastifyError & { constraint?: string }, req, reply) => {
    if (e instanceof ApiError) return reply.status(e.status).send({ error: { code: e.code, message: e.message } });
    if (e.validation) return reply.status(400).send({ error: { code: 'invalid', message: e.message.replace(/^(body|querystring|params)\/?/, '').trim() } });
    if (e.statusCode && e.statusCode < 500) return reply.status(e.statusCode).send({ error: { code: e.statusCode === 429 ? 'slow_down' : 'invalid', message: e.statusCode === 429 ? 'Too many requests. Wait a minute and try again.' : e.message } });
    // Database rules are the last line of defence. Report them as conflicts, without the internals.
    if (/^23/.test(e.code ?? '')) return reply.status(409).send({ error: { code: 'conflict', message: 'That change breaks a rule or clashes with existing data' } });
    req.log.error(e); if (!opts.log) console.error(e);
    return reply.status(500).send({ error: { code: 'server_error', message: 'Something went wrong on our side. Try again.' } });
  });
  app.setNotFoundHandler((_q, reply) => reply.status(404).send({ error: { code: 'not_found', message: 'No such address' } }));
  app.get('/health', { schema: { tags: ['System'], summary: 'Is the API and its database up?' } }, async () => {
    await db.one('SELECT 1 AS ok');
    // One trip to an open connection. Over about 10 ms means the API and database are in different regions.
    const t = performance.now(); await db.one('SELECT 1 AS ok');
    return { ok: true, sandbox: config.sandbox, databaseMs: Math.round(performance.now() - t), region: process.env.VERCEL_REGION };
  });
  // Vercel calls this on the schedule in vercel.json.
  app.get('/jobs/run', { schema: { tags: ['System'], summary: 'Run timed work now. Needs CRON_SECRET.' } }, async (req, reply) => {
    if (!config.cronSecret || !same(req.headers.authorization ?? '', `Bearer ${config.cronSecret}`)) return reply.status(401).send({ error: { code: 'signed_out', message: 'Not allowed' } });
    await runAll(); return { ok: true };
  });
  if (serverless && config.runJobs) app.addHook('onRequest', async () => runIfDue());
  for (const r of [auth, files, customer, shared, vendor, admin]) await app.register(r);
  return app;
}
