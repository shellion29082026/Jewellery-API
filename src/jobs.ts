/** Timed work. Safe to run on several servers: each round takes a database lock. */
import { db, pool, setting, tx, type Row, type Timers } from './db.ts';
import { afterReply } from './background.ts';
import { closeCheckout, endOrder, lockSub, notify, readCode, rupees } from './orders.ts';
import { messenger, payments, storage } from './providers.ts';

const each = async (rows: Row[], work: (r: Row) => Promise<unknown>, what: string) => { for (const r of rows) try { await work(r); } catch (e) { console.error(`${what} failed for ${r.id}:`, (e as Error).message); } };

export async function expireCheckouts() { await each(await db.q("SELECT id FROM checkouts WHERE status = 'Open' AND expires_at < now() LIMIT 200"), (r) => tx(async (c) => { await c.q('SELECT 1 FROM checkouts WHERE id = $1 FOR UPDATE', [r.id]); await closeCheckout(c, r.id, 'Expired'); }), 'Closing checkout'); }
export async function expireOrders() {
  await each(await db.q("SELECT id FROM sub_orders WHERE status = 'awaiting' AND respond_by < now() LIMIT 200"), (r) => tx(async (c) => { const s = await lockSub(c, r.id); if (s.status === 'awaiting') await endOrder(c, s, 'expired', 'No reply from the shop in time', 'System', true); }), 'Expiring order');
  const t = await setting<Timers>('timers');
  await each(await db.q("SELECT id FROM sub_orders WHERE status = 'ready_pickup' AND ready_at < now() - make_interval(hours => $1) LIMIT 200", [t.pickupHoldHours]), (r) => tx(async (c) => { const s = await lockSub(c, r.id); if (s.status === 'ready_pickup') await endOrder(c, s, 'no_show', `Not collected within ${t.pickupHoldHours} hours`, 'System', true); }), 'Closing uncollected order');
}
export async function releasePayouts() {
  const t = await setting<Timers>('timers');
  await db.q("UPDATE sub_orders SET payout = 'Payable' WHERE payout = 'On hold' AND status = 'completed' AND completed_at < now() - make_interval(days => $1)", [t.returnDays]);
}
export async function sendRefund(id: number) {
  // Claim first. If the server stops midway, the same key is sent again, which the gateway ignores.
  const r = await db.one("UPDATE refunds SET status = 'Sending', sent_at = now() WHERE id = $1 AND (status IN ('Pending','Failed') OR (status = 'Sending' AND sent_at < now() - interval '5 minutes')) RETURNING *", [id]); if (!r) return false;
  const p = await db.one('SELECT gateway_payment_id FROM payments WHERE id = $1', [r.paymentId]);
  try {
    if (!p?.gatewayPaymentId) throw new Error('No gateway payment to refund');
    const done = await payments.refund({ paymentId: p.gatewayPaymentId, amount: r.amount, key: `refund-${r.id}` });
    await tx(async (c) => {
      await c.q("UPDATE refunds SET status = 'Refunded', gateway_ref = $2, sent_at = now() WHERE id = $1", [r.id, done.id]);
      await c.q("UPDATE payments SET status = 'Refunded' WHERE id = $1 AND status = 'Refund due'", [r.paymentId]);
      const s = r.subOrderId && await c.one('SELECT o.customer_id, o.method FROM sub_orders s JOIN orders o ON o.id = s.order_id WHERE s.id = $1', [r.subOrderId]);
      if (s) await notify(c, 'customer', s.customerId, 'Refund sent', { amount: rupees(r.amount), method: s.method }, r.subOrderId);
    });
    return true;
  } catch (e) { await db.q("UPDATE refunds SET status = 'Failed' WHERE id = $1", [r.id]); console.error(`Refund ${r.id} failed:`, (e as Error).message); return false; }
}
export async function sendRefunds() { if (!(await setting('platform')).autoRefund) return; await each(await db.q("SELECT id FROM refunds WHERE status = 'Pending' OR (status = 'Sending' AND sent_at < now() - interval '5 minutes') ORDER BY id LIMIT 50"), (r) => sendRefund(r.id), 'Refund'); }
export async function sendMessages() {
  await each(await db.q('SELECT * FROM notifications WHERE sent_at IS NULL AND attempts < 5 ORDER BY id LIMIT 100'), async (n) => {
    await db.q('UPDATE notifications SET attempts = attempts + 1 WHERE id = $1', [n.id]); let body = n.body as string;
    if (body.includes('{code}')) { const s = await db.one('SELECT code_encrypted FROM sub_orders WHERE id = $1', [n.ref]); body = body.replace('{code}', (s && readCode(s)) ?? 'in the app'); }
    await messenger.notify({ kind: n.kind, id: n.subjectId }, n.title, body); await db.q('UPDATE notifications SET sent_at = now() WHERE id = $1', [n.id]);
  }, 'Message');
}
export async function tidy() {
  await db.q("UPDATE try_ons SET status = 'Failed', error = 'Took too long' WHERE status = 'Working' AND at < now() - interval '2 minutes'");
  await each(await db.q('SELECT id FROM files WHERE delete_after < now() LIMIT 200'), async (f) => { await storage.remove(f.id); await db.q('DELETE FROM files WHERE id = $1', [f.id]); }, 'Deleting file');
  await db.q('DELETE FROM sessions WHERE expires_at < now()'); await db.q("DELETE FROM otp_codes WHERE expires_at < now() - interval '1 day'");
}
export async function runAll() {
  const c = await pool.connect();
  try {
    // Tied to a transaction, so shared connection poolers cannot leave the lock behind.
    await c.query('BEGIN');
    try {
      if (!(await c.query('SELECT pg_try_advisory_xact_lock(8842) AS ok')).rows[0].ok) return;
      for (const job of [expireCheckouts, expireOrders, releasePayouts, sendRefunds, sendMessages, tidy]) await job();
    } finally { await c.query('COMMIT'); }
  } finally { c.release(); }
}
export function startJobs(everyMs = 15_000) {
  let busy = false;
  const t = setInterval(async () => { if (busy) return; busy = true; try { await runAll(); } catch (e) { console.error('Timed work failed:', (e as Error).message); } finally { busy = false; } }, everyMs);
  return () => clearInterval(t);
}

let last = 0;
/** For hosts that sleep between requests: any request can start a round, at most one every 15 seconds. */
export function runIfDue() {
  if (Date.now() - last < 15_000) return;
  last = Date.now();
  afterReply(runAll().catch((e) => console.error('Timed work failed:', (e as Error).message)));
}
