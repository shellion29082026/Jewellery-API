const env = process.env;
/** On Vercel nothing runs between requests and the disk is not kept. */
export const serverless = !!env.VERCEL;
export const production = env.NODE_ENV === 'production';
const need = (key: string, dev: string) => {
  const v = env[key]; if (v) return v;
  if (production) throw new Error(`Set ${key} before starting in production`);
  return dev;
};
export const config = {
  port: Number(env.PORT ?? 4000),
  databaseUrl: need('DATABASE_URL', 'postgres://postgres@localhost:5432/jewellery'),
  databaseSsl: env.DATABASE_SSL === 'true',
  /** 32 bytes, base64. Encrypts PAN and handover codes. Losing it makes them unreadable. */
  dataKey: Buffer.from(need('DATA_KEY', Buffer.alloc(32, 7).toString('base64')), 'base64'),
  webhookSecret: need('PAYMENT_WEBHOOK_SECRET', 'dev-webhook-secret'),
  corsOrigins: need('CORS_ORIGINS', 'http://localhost:5173').split(','),
  filesDir: env.FILES_DIR ?? './storage',
  adminUrl: env.ADMIN_URL ?? 'http://localhost:5173',
  /** Payments, messages and try-on are stand-ins until real providers are added in providers.ts. */
  sandbox: env.SANDBOX ? env.SANDBOX === 'true' : !production,
  requestsPerMinute: Number(env.REQUESTS_PER_MINUTE ?? 300),
  /** Test servers only: shows sign-in codes on screen, so anyone can sign in as anyone. */
  showCodes: env.SHOW_CODES ? env.SHOW_CODES === 'true' : !production,
  /** Vercel sends this to /jobs/run on its schedule. */
  cronSecret: env.CRON_SECRET ?? '',
  filesInDatabase: env.FILES_IN ? env.FILES_IN === 'database' : serverless,
  maxUploadMb: serverless ? 4 : 8,
  runJobs: env.RUN_JOBS !== 'false',
  trustProxy: env.TRUST_PROXY ? env.TRUST_PROXY === 'true' : serverless,
};
if (config.dataKey.length !== 32) throw new Error('DATA_KEY must be 32 bytes in base64');
if (!config.sandbox) throw new Error('No live payment, message or try-on provider is built in yet. Add them in src/providers.ts, or set SANDBOX=true for a test server.');
