import { Type, type Static, type TObject, type TSchema } from '@sinclair/typebox';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { db, type Db, type Row } from './db.ts';
import { hash } from './secure.ts';

export const T = Type;
export class ApiError extends Error {
  status: number; code: string;
  constructor(status: number, code: string, message: string) { super(message); this.status = status; this.code = code; }
}
export const bad = (message: string, code = 'invalid') => new ApiError(400, code, message);
export const gone = (what: string) => new ApiError(404, 'not_found', `${what} was not found`);
export const clash = (message: string, code = 'conflict') => new ApiError(409, code, message);
export function found<V>(v: V, what: string): NonNullable<V> { if (v === undefined || v === null) throw gone(what); return v; }

export type Kind = 'customer' | 'vendor' | 'staff';
export type Area = 'Orders' | 'Refunds' | 'Vendors' | 'Catalogue' | 'Finance' | 'Payouts' | 'Support' | 'Try-on' | 'Staff access';
export interface Me { kind: Kind; id: string; name: string; areas: string[]; status: string; token: string }

export async function whoIs(req: FastifyRequest): Promise<Me | undefined> {
  const h = req.headers.authorization; if (!h?.startsWith('Bearer ')) return;
  const token = hash(h.slice(7));
  // One trip to the database, whoever it is.
  const s = await db.one(`SELECT s.kind, s.subject_id AS id, f.name, r.areas, v.owner, v.shop, v.status AS vendor_status, c.name AS customer, c.status AS customer_status
    FROM sessions s
    LEFT JOIN staff f ON s.kind = 'staff' AND f.id::text = s.subject_id AND f.active LEFT JOIN roles r ON r.name = f.role
    LEFT JOIN vendors v ON s.kind = 'vendor' AND v.id = s.subject_id
    LEFT JOIN customers c ON s.kind = 'customer' AND c.id = s.subject_id AND c.status NOT IN ('Blocked','Deleted')
    WHERE s.token_hash = $1 AND s.expires_at > now()`, [token]);
  if (!s) return;
  const id = s.id as string;
  if (s.kind === 'staff') return s.name === null ? undefined : { kind: 'staff', id, name: s.name, areas: s.areas, status: 'Active', token };
  if (s.kind === 'vendor') return s.vendorStatus === null ? undefined : { kind: 'vendor', id, name: s.owner || s.shop || id, areas: [], status: s.vendorStatus, token };
  return s.customerStatus === null ? undefined : { kind: 'customer', id, name: s.customer || 'Customer', areas: [], status: s.customerStatus, token };
}

interface Opts<B extends TSchema, Q extends TSchema> { as?: Kind | Kind[]; area?: Area | Area[]; vendorStatus?: string[]; summary: string; body?: B; query?: Q; limit?: number; raw?: boolean }
interface Ctx<B, Q, A> { body: B; query: Q; params: Record<string, string>; me: A; req: FastifyRequest; reply: FastifyReply }
type Verb = 'get' | 'post' | 'put' | 'patch' | 'delete';

/** Registers routes that always state who may call them, so a missing check is visible. */
export function routes(app: FastifyInstance, tag: string) {
  const add = (method: Verb) => <B extends TSchema = TObject, Q extends TSchema = TObject, O extends Opts<B, Q> = Opts<B, Q>>(url: string, opts: O & Opts<B, Q>, handler: (c: Ctx<Static<B>, Static<Q>, O['as'] extends string | string[] ? Me : Me | undefined>) => unknown) => {
    const keys = [...url.matchAll(/:(\w+)/g)].map((m) => m[1]);
    app.route({
      method: method.toUpperCase() as 'GET', url,
      config: (opts.limit ? { rateLimit: { max: opts.limit, timeWindow: '1 minute' } } : {}) as object,
      schema: { tags: [tag], summary: opts.summary, ...(opts.body && !opts.raw ? { body: opts.body } : {}), ...(opts.query ? { querystring: opts.query } : {}), ...(keys.length ? { params: T.Object(Object.fromEntries(keys.map((k) => [k, T.String({ maxLength: 80 })]))) } : {}), ...(opts.as ? { security: [{ token: [] }] } : {}) },
      handler: async (req, reply) => {
        const me = await whoIs(req);
        if (opts.as) {
          if (!me) throw new ApiError(401, 'signed_out', 'Sign in to continue');
          if (![opts.as].flat().includes(me.kind)) throw new ApiError(403, 'not_allowed', 'This account cannot do that');
          if (me.kind === 'staff' && opts.area && ![opts.area].flat().some((a) => me.areas.includes(a))) throw new ApiError(403, 'not_allowed', `Your role does not include ${[opts.area].flat().join(' or ')}`);
          if (me.kind === 'vendor' && !(opts.vendorStatus ?? ['Active']).includes(me.status)) throw new ApiError(403, 'shop_not_active', `Your shop is ${me.status.toLowerCase()}`);
        }
        return handler({ body: req.body as Static<B>, query: req.query as Static<Q>, params: req.params as Record<string, string>, me: me as Me, req, reply });
      },
    });
  };
  return { get: add('get'), post: add('post'), put: add('put'), patch: add('patch'), del: add('delete') };
}

export const Text = (max = 200, min = 1) => T.String({ minLength: min, maxLength: max, pattern: min ? '\\S' : undefined });
export const Paise = (min = 0) => T.Integer({ minimum: min, maximum: 1_000_000_000_00 });
export const Reason = T.Object({ reason: Text(500) });
export const Page = { limit: T.Optional(T.Integer({ minimum: 1, maximum: 100, default: 25 })), offset: T.Optional(T.Integer({ minimum: 0, default: 0 })) };
export const pick = <S extends string>(...v: S[]) => T.Unsafe<S>({ type: 'string', enum: v });

/** Collects optional filters into a WHERE clause with numbered arguments. */
export function where() {
  const parts: string[] = [], args: unknown[] = [];
  return {
    args,
    add(sql: string, value: unknown) { if (value === undefined || value === null || value === '') return this; args.push(value); parts.push(sql.replaceAll('?', `$${args.length}`)); return this; },
    raw(sql: string) { parts.push(sql); return this; },
    get sql() { return parts.length ? `WHERE ${parts.join(' AND ')}` : ''; },
  };
}
export async function page(select: string, from: string, w: ReturnType<typeof where>, order: string, q: { limit?: number; offset?: number }, c: Db = db) {
  const [n, items] = await Promise.all([
    c.one<{ n: number }>(`SELECT count(*) AS n FROM ${from} ${w.sql}`, w.args),
    c.q(`SELECT ${select} FROM ${from} ${w.sql} ORDER BY ${order} LIMIT ${Number(q.limit ?? 25)} OFFSET ${Number(q.offset ?? 0)}`, w.args),
  ]);
  return { total: n!.n, items };
}
export const like = (s?: string) => s && `%${s.replace(/[\\%_]/g, '\\$&')}%`;

/** Updates only allowed columns. Keys come from this list, never from the request. */
export async function patchRow(c: Db, table: string, key: string, id: unknown, body: Row, columns: Record<string, string>) {
  const set = Object.entries(columns).filter(([k]) => body[k] !== undefined);
  if (!set.length) throw bad('Nothing to change');
  return c.one(`UPDATE ${table} SET ${set.map(([, col], i) => `${col} = $${i + 2}`).join(', ')} WHERE ${key} = $1 RETURNING *`, [id, ...set.map(([k]) => body[k])]);
}
export const audit = (c: Db, me: Me, action: string, target: string, reason?: string, detail?: unknown) => c.q('INSERT INTO audit_log (who, action, target, reason, detail) VALUES ($1,$2,$3,$4,$5)', [me.name, action, target, reason ?? null, detail === undefined ? null : JSON.stringify(detail)]);
