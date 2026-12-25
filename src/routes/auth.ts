import type { FastifyInstance, FastifyRequest } from 'fastify';
import { config, production } from '../config.ts';
import { db, tx, type Db } from '../db.ts';
import { ApiError, bad, pick, routes, T, Text, type Kind } from '../http.ts';
import { messenger } from '../providers.ts';
import { checkPassword, codeHash, hash, hashPassword, newToken, same, sixDigits } from '../secure.ts';

const days = { customer: 30, vendor: 30, staff: 0.5 };
async function signIn(c: Db, kind: Kind, id: string, req: FastifyRequest) {
  const token = newToken();
  const s = await c.one('INSERT INTO sessions (token_hash, kind, subject_id, ip, agent, expires_at) VALUES ($1,$2,$3,$4,$5, now() + make_interval(secs => $6)) RETURNING expires_at', [hash(token), kind, id, req.ip, (req.headers['user-agent'] ?? '').slice(0, 200), days[kind] * 86400]);
  return { token, expiresAt: s!.expiresAt };
}
const log = (req: FastifyRequest, kind: Kind, who: string, result: string) => db.q('INSERT INTO login_events (kind, who, result, ip, agent) VALUES ($1,$2,$3,$4,$5)', [kind, who, result, req.ip, (req.headers['user-agent'] ?? '').slice(0, 200)]);
const Phone = T.String({ pattern: '^[6-9][0-9]{9}$' }), Email = T.String({ pattern: '^\\S+@\\S+\\.\\S+$', maxLength: 200 });
const Password = T.String({ minLength: 10, maxLength: 200 });

export default async function (app: FastifyInstance) {
  const r = routes(app, 'Sign in');

  for (const kind of ['customer', 'vendor'] as const) {
    const Contact = kind === 'customer' ? T.Union([T.Object({ phone: Phone }), T.Object({ email: Email })]) : T.Object({ phone: Phone });
    const contactOf = (b: object) => { const { phone, email } = b as { phone?: string; email?: string }; return phone ? { column: 'phone', value: phone } : { column: 'email', value: email!.toLowerCase() }; };

    r.post(`/auth/${kind}/code`, { summary: `Send a sign-in code to a ${kind}`, body: Contact, limit: 30 }, async ({ body }) => {
      const to = contactOf(body);
      const recent = (await db.one<{ n: number }>("SELECT count(*) AS n FROM otp_codes WHERE audience = $1 AND contact = $2 AND created_at > now() - interval '1 hour'", [kind, to.value]))!.n;
      if (recent >= 5) throw new ApiError(429, 'too_many_codes', 'Too many codes requested. Try again in an hour.');
      const code = sixDigits();
      await db.q("INSERT INTO otp_codes (audience, contact, code_hash, expires_at) VALUES ($1,$2,$3, now() + interval '10 minutes')", [kind, to.value, codeHash(to.value, code)]);
      await messenger.code(to.value, code);
      return { sent: true, ...(config.sandbox && !production ? { devCode: code } : {}) };
    });

    r.post(`/auth/${kind}/verify`, { summary: `Check the code and sign the ${kind} in`, body: T.Intersect([Contact, T.Object({ code: T.String({ pattern: '^[0-9]{6}$' }) })]), limit: 60 }, async ({ body, req }) => {
      const to = contactOf(body);
      // The attempt is counted before the code is compared, so parallel guesses gain nothing.
      const o = await db.one(`UPDATE otp_codes SET attempts = attempts + 1 WHERE id = (SELECT id FROM otp_codes WHERE audience = $1 AND contact = $2 AND used_at IS NULL AND expires_at > now() ORDER BY id DESC LIMIT 1) AND attempts < 5 RETURNING id, code_hash`, [kind, to.value]);
      if (!o || !same(o.codeHash, codeHash(to.value, (body as { code: string }).code))) { await log(req, kind, to.value, 'Wrong code'); throw bad('That code is wrong or has expired', 'wrong_code'); }
      return tx(async (c) => {
        if (!(await c.one('UPDATE otp_codes SET used_at = now() WHERE id = $1 AND used_at IS NULL RETURNING id', [o.id]))) throw bad('That code has already been used', 'wrong_code');
        const table = kind === 'customer' ? 'customers' : 'vendors', extra = kind === 'customer' ? 'name' : 'shop';
        const isNew = await c.one(`INSERT INTO ${table} (${to.column}) VALUES ($1) ON CONFLICT (${to.column}) DO NOTHING RETURNING id`, [to.value]);
        const u = (await c.one(`SELECT id, status, ${extra} AS name FROM ${table} WHERE ${to.column} = $1`, [to.value]))!;
        if (u.status === 'Blocked') throw new ApiError(403, 'account_blocked', 'This account is blocked. Contact support.');
        return { ...(await signIn(c, kind, u.id, req)), isNew: !!isNew, account: u };
      });
    });
  }

  r.post('/auth/staff/login', { summary: 'Staff sign-in', body: T.Object({ email: Email, password: T.String({ maxLength: 200 }) }), limit: 10 }, async ({ body, req }) => {
    const email = body.email.toLowerCase(), s = await db.one('SELECT id, name, role, password_hash, active, locked_until FROM staff WHERE email = $1', [email]);
    const right = await checkPassword(body.password, s?.passwordHash ?? null);
    if (s?.lockedUntil && s.lockedUntil > new Date()) { await log(req, 'staff', email, 'Blocked: account locked'); throw new ApiError(429, 'locked', 'Too many wrong passwords. Try again in 15 minutes.'); }
    if (!s || !right || !s.active) {
      if (s && !right) await db.q("UPDATE staff SET failed_logins = CASE WHEN failed_logins >= 4 THEN 0 ELSE failed_logins + 1 END, locked_until = CASE WHEN failed_logins >= 4 THEN now() + interval '15 minutes' END WHERE id = $1", [s.id]);
      await log(req, 'staff', email, 'Wrong email or password'); throw new ApiError(401, 'wrong_login', 'Wrong email or password');
    }
    await db.q('UPDATE staff SET failed_logins = 0, locked_until = NULL, last_login_at = now() WHERE id = $1', [s.id]); await log(req, 'staff', email, 'Signed in');
    const areas = (await db.one('SELECT areas FROM roles WHERE name = $1', [s.role]))!.areas;
    return { ...(await signIn(db, 'staff', String(s.id), req)), account: { id: s.id, name: s.name, role: s.role, areas } };
  });
  r.post('/auth/staff/forgot', { summary: 'Email a password reset link', body: T.Object({ email: Email }), limit: 5 }, async ({ body }) => {
    const s = await db.one('SELECT id FROM staff WHERE email = $1 AND active', [body.email.toLowerCase()]);
    if (s) await sendStaffLink(db, s.id, body.email.toLowerCase(), '30 minutes');
    return { sent: true }; // the same answer either way
  });
  r.post('/auth/staff/password', { summary: 'Set a password from an invite or reset link', body: T.Object({ token: T.String({ maxLength: 100 }), password: Password }), limit: 10 }, async ({ body }) => {
    const password = await hashPassword(body.password);
    return tx(async (c) => {
      const t = await c.one('UPDATE staff_tokens SET used_at = now() WHERE token_hash = $1 AND used_at IS NULL AND expires_at > now() RETURNING staff_id', [hash(body.token)]);
      if (!t) throw bad('This link has expired. Ask for a new one.', 'link_expired');
      await c.q('UPDATE staff SET password_hash = $2, failed_logins = 0, locked_until = NULL WHERE id = $1', [t.staffId, password]);
      await c.q("DELETE FROM sessions WHERE kind = 'staff' AND subject_id = $1", [String(t.staffId)]);
      return { saved: true };
    });
  });

  const all: Kind[] = ['customer', 'vendor', 'staff'];
  r.get('/auth/me', { as: all, vendorStatus: ['Draft', 'Pending review', 'Changes requested', 'Active', 'Suspended', 'Rejected'], summary: 'Who is signed in' }, ({ me }) => ({ kind: me!.kind, id: me!.id, name: me!.name, status: me!.status, areas: me!.areas }));
  r.post('/auth/logout', { as: all, vendorStatus: ['Draft', 'Pending review', 'Changes requested', 'Active', 'Suspended', 'Rejected'], summary: 'Sign out here, or everywhere', body: T.Object({ everywhere: T.Optional(T.Boolean()) }) }, async ({ me, body }) => {
    if (body.everywhere) await db.q('DELETE FROM sessions WHERE kind = $1 AND subject_id = $2', [me!.kind, me!.id]); else await db.q('DELETE FROM sessions WHERE token_hash = $1', [me!.token]);
    return { signedOut: true };
  });
  r.post('/devices', { as: ['customer', 'vendor'], summary: 'Register a phone for push notifications', body: T.Object({ token: Text(500), platform: pick('android', 'ios') }) }, async ({ me, body }) => {
    await db.q('INSERT INTO devices (token, kind, subject_id, platform) VALUES ($1,$2,$3,$4) ON CONFLICT (token) DO UPDATE SET kind = $2, subject_id = $3, platform = $4, seen_at = now()', [body.token, me!.kind, me!.id, body.platform]); return { saved: true };
  });
}
export async function sendStaffLink(c: Db, staffId: number, email: string, life: '30 minutes' | '3 days') {
  const token = newToken();
  await c.q(`INSERT INTO staff_tokens (token_hash, staff_id, expires_at) VALUES ($1,$2, now() + $3::interval)`, [hash(token), staffId, life]);
  await messenger.invite(email, `${config.adminUrl}/#password?token=${token}`);
}
