/** Notifications and support tickets, used by customers and vendors alike, and the payment webhook. */
import type { FastifyInstance } from 'fastify';
import { randomUUID } from 'node:crypto';
import { config } from '../config.ts';
import { db, tx } from '../db.ts';
import { ApiError, clash, found, Page, page, pick, routes, T, Text, where } from '../http.ts';
import { placeOrder } from '../orders.ts';
import { same, sign } from '../secure.ts';

const both = { as: ['customer', 'vendor'] as ('customer' | 'vendor')[], vendorStatus: ['Draft', 'Pending review', 'Changes requested', 'Active', 'Suspended', 'Rejected'] };

export async function takeGatewayMessage(raw: string, signature: string) {
  if (!same(signature, sign(raw))) throw new ApiError(401, 'bad_signature', 'Signature does not match');
  const e = JSON.parse(raw) as { id: string; type: string; data: { orderId: string; paymentId: string; amount: number; method?: string } };
  return tx(async (c) => {
    if (!(await c.one('INSERT INTO gateway_events (id, type, payload) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING RETURNING id', [e.id, e.type, raw]))) return { ok: true, repeated: true };
    const p = await c.one('SELECT * FROM payments WHERE gateway_order_id = $1 FOR UPDATE', [e.data.orderId]); if (!p) return { ok: true, ignored: true };
    if (e.type === 'payment.failed') { await c.q("UPDATE payments SET status = 'Failed' WHERE id = $1 AND status = 'Pending'", [p.id]); return { ok: true }; }
    if (e.type !== 'payment.captured' || !['Pending', 'Failed'].includes(p.status)) return { ok: true, ignored: true };
    if (e.data.amount !== p.amount) throw new ApiError(422, 'amount_mismatch', 'Amount does not match the checkout');
    const paid = (await c.one("UPDATE payments SET status = 'Paid', gateway_payment_id = $2, method = coalesce($3, method), paid_at = now() WHERE id = $1 RETURNING *", [p.id, e.data.paymentId, e.data.method ?? null]))!;
    const order = await placeOrder(c, paid);
    return { ok: true, orderId: order?.id ?? null };
  });
}

export default async function (app: FastifyInstance) {
  const r = routes(app, 'Messages and support');
  r.get('/notifications', { ...both, summary: 'Your notifications', query: T.Object(Page) }, async ({ me, query }) => {
    const p = await page('id, title, body, ref, read_at, at', 'notifications', where().add('kind = ?', me!.kind).add('subject_id = ?', me!.id), 'id DESC', query);
    return { ...p, items: p.items.map((n) => ({ ...n, body: n.body.replace('{code}', 'shown on the order') })), unread: (await db.one<{ n: number }>('SELECT count(*) AS n FROM notifications WHERE kind = $1 AND subject_id = $2 AND read_at IS NULL', [me!.kind, me!.id]))!.n };
  });
  r.post('/notifications/read', { ...both, summary: 'Mark one, or all, as read', body: T.Object({ id: T.Optional(T.Integer()) }) }, async ({ me, body }) => { await db.q('UPDATE notifications SET read_at = now() WHERE kind = $1 AND subject_id = $2 AND read_at IS NULL AND ($3::bigint IS NULL OR id = $3)', [me!.kind, me!.id, body.id ?? null]); return { read: true }; });
  r.get('/tickets', { ...both, summary: 'Your support tickets', query: T.Object(Page) }, ({ me, query }) => page('id, topic, subject, about, status, at', 'tickets', where().add('from_kind = ?', me!.kind).add('from_id = ?', me!.id), 'at DESC', query));
  r.post('/tickets', { ...both, summary: 'Ask support', limit: 10, body: T.Object({ topic: Text(40), text: Text(3000), about: T.Optional(T.String({ maxLength: 40 })) }) }, ({ me, body }) => tx(async (c) => {
    const t = (await c.one('INSERT INTO tickets (from_kind, from_id, topic, subject, about) VALUES ($1,$2,$3,$4,$5) RETURNING *', [me!.kind, me!.id, body.topic, body.text.split('\n')[0].slice(0, 120), body.about ?? '']))!;
    await c.q('INSERT INTO ticket_messages (ticket_id, by_kind, by_name, text) VALUES ($1,$2,$3,$4)', [t.id, me!.kind, me!.name, body.text]); return t;
  }));
  const own = (id: string, kind: string, by: string) => db.one('SELECT id, topic, subject, about, status, at FROM tickets WHERE id = $1 AND from_kind = $2 AND from_id = $3', [id, kind, by]);
  r.get('/tickets/:id', { ...both, summary: 'One ticket and its messages' }, async ({ me, params }) => ({ ...found(await own(params.id, me!.kind, me!.id), 'Ticket'), messages: await db.q('SELECT by_kind, by_name, text, at FROM ticket_messages WHERE ticket_id = $1 ORDER BY id', [params.id]) }));
  r.post('/tickets/:id/messages', { ...both, summary: 'Add a message', limit: 20, body: T.Object({ text: Text(3000) }) }, async ({ me, params, body }) => {
    const t = found(await own(params.id, me!.kind, me!.id), 'Ticket'); if (t.status === 'Closed') throw clash('This ticket is closed. Open a new one.', 'ticket_closed');
    await db.q('INSERT INTO ticket_messages (ticket_id, by_kind, by_name, text) VALUES ($1,$2,$3,$4)', [t.id, me!.kind, me!.name, body.text]); await db.q("UPDATE tickets SET status = CASE WHEN status = 'Escalated' THEN status ELSE 'Open' END WHERE id = $1", [t.id]); return { sent: true };
  });

  const w = routes(app, 'Payments');
  // The signature covers the exact bytes, so this route reads the body as text.
  await app.register(async (hook) => {
    hook.removeAllContentTypeParsers(); hook.addContentTypeParser('*', { parseAs: 'string' }, (_q, body, done) => done(null, body));
    routes(hook, 'Payments').post('/webhooks/payments', { summary: 'Signed messages from the payment gateway', raw: true }, ({ req }) => takeGatewayMessage(String(req.body), String(req.headers['x-signature'] ?? '')));
  });
  if (config.sandbox) w.post('/sandbox/pay', { as: 'customer', summary: 'Test servers only: act as the gateway for a payment', body: T.Object({ gatewayOrderId: T.String(), result: pick('paid', 'failed') }) }, async ({ me, body }) => {
    const p = found(await db.one('SELECT p.* FROM payments p JOIN checkouts k ON k.id = p.checkout_id WHERE p.gateway_order_id = $1 AND k.customer_id = $2', [body.gatewayOrderId, me!.id]), 'Payment');
    const raw = JSON.stringify({ id: `evt_${randomUUID()}`, type: body.result === 'paid' ? 'payment.captured' : 'payment.failed', data: { orderId: p.gatewayOrderId, paymentId: `pay_${randomUUID()}`, amount: p.amount, method: p.method } });
    return takeGatewayMessage(raw, sign(raw));
  });
}
