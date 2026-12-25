/** Stock, checkout and order rules. Every function here runs inside the caller's transaction. */
import { setting, type Db, type Row, type Timers } from './db.ts';
import { ApiError, bad, clash, found, gone } from './http.ts';
import { decrypt, encrypt, same, sixDigits } from './secure.ts';
import { jewelleryGstPct, panAbove, pricePiece, rateOf, settle, splitDiscount, statusLabel, type MoneyConfig, type Metal, type Piece, type Rates, type SubStatus } from './rules.ts';

const isGold = (m: string) => m === '22K gold' || m === '18K gold';
export const toPiece = (p: Row): Piece => ({ metal: p.metal as Metal, weightMg: p.weightMg, makingPct: p.makingPct, stones: p.stones, fixedPrice: p.fixedPrice });

export async function currentRates(c: Db) {
  const rows = await c.q('SELECT metal, paise_per_gram, set_at FROM current_rates');
  const rates = Object.fromEntries(rows.map((r) => [r.metal, r.paisePerGram])) as Rates;
  return { rates, setAt: rows.reduce<Date | null>((a, r) => (!a || r.setAt < a ? r.setAt : a), null), complete: rows.length === 3 };
}

/** Queues a message from a template. A worker sends it, so a slow provider never delays an order. */
export async function notify(c: Db, kind: 'customer' | 'vendor', id: string, template: string, vars: Record<string, string | number>, ref?: string) {
  const t = await c.one('SELECT body FROM message_templates WHERE name = $1', [template]);
  const body = (t?.body ?? template).replace(/\{(\w+)\}/g, (_: string, k: string) => String(vars[k] ?? ''));
  await c.q('INSERT INTO notifications (kind, subject_id, title, body, ref) VALUES ($1,$2,$3,$4,$5)', [kind, id, template, body, ref ?? null]);
}
const say = (c: Db, id: string, text: string, by: string) => c.q('INSERT INTO order_events (sub_order_id, text, by_whom) VALUES ($1,$2,$3)', [id, text, by]);
export const rupees = (p: number) => '₹' + (p / 100).toLocaleString('en-IN', { maximumFractionDigits: 0 });

// Stock ----------------------------------------------------------------------

/** Rows are locked in SKU order, so two checkouts can never wait on each other. */
async function hold(c: Db, checkoutId: string, lines: { sku: string; qty: number; metal: string; name: string }[]) {
  const skus = lines.map((l) => l.sku).sort();
  const stock = await c.q('SELECT sku, on_hand - held AS free FROM variants WHERE sku = ANY($1) ORDER BY sku FOR UPDATE', [skus]);
  for (const l of lines) {
    const free = stock.find((s) => s.sku === l.sku)?.free ?? 0;
    if (free < l.qty) throw clash(free ? `Only ${free} of ${l.name} left` : `${l.name} has just sold out`, 'out_of_stock');
    await c.q('UPDATE variants SET held = held + $2 WHERE sku = $1', [l.sku, l.qty]);
    if (isGold(l.metal)) {
      const got = await c.q("UPDATE pieces SET state = 'Held', checkout_id = $2 WHERE huid IN (SELECT huid FROM pieces WHERE sku = $1 AND state = 'In stock' ORDER BY huid LIMIT $3 FOR UPDATE) RETURNING huid", [l.sku, checkoutId, l.qty]);
      if (got.length !== l.qty) throw clash(`${l.name} is missing a hallmark ID in stock`, 'stock_mismatch');
    }
  }
}
export async function closeCheckout(c: Db, id: string, status: 'Expired' | 'Cancelled') {
  const ch = await c.one("UPDATE checkouts SET status = $2 WHERE id = $1 AND status = 'Open' RETURNING id", [id, status]); if (!ch) return false;
  const lines = await c.q('SELECT sku, qty FROM checkout_lines WHERE checkout_id = $1 ORDER BY sku', [id]);
  for (const l of lines) await c.q('UPDATE variants SET held = held - $2 WHERE sku = $1', [l.sku, l.qty]);
  await c.q("UPDATE pieces SET state = 'In stock', checkout_id = NULL WHERE checkout_id = $1 AND state = 'Held'", [id]);
  return true;
}
async function restock(c: Db, subId: string, reason: string, by: string) {
  for (const l of await c.q('SELECT sku, qty, huids FROM order_lines WHERE sub_order_id = $1 ORDER BY sku', [subId])) {
    await c.q('UPDATE variants SET on_hand = on_hand + $2 WHERE sku = $1', [l.sku, l.qty]);
    await c.q("UPDATE pieces SET state = 'In stock', checkout_id = NULL WHERE huid = ANY($1) AND state = 'Sold'", [l.huids]);
    await c.q("INSERT INTO stock_moves (sku, change, kind, reason, huid, by_whom) VALUES ($1,$2,'Return',$3,$4,$5)", [l.sku, l.qty, reason, l.huids.join(', ') || null, by]);
  }
}

// Checkout -------------------------------------------------------------------

export interface ShopChoice { vendorId: string; mode: 'Pickup' | 'Delivery'; slot?: string; slotDate?: string }
const indiaDate = (d = new Date()) => d.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });

async function checkSlot(c: Db, v: Row, choice: ShopChoice) {
  if (!choice.slot || !choice.slotDate) throw bad(`Choose a pickup time for ${v.shop}`, 'slot_needed');
  if (!v.slots.includes(choice.slot)) throw bad(`${v.shop} does not offer that pickup time`, 'slot_unavailable');
  const today = indiaDate(), last = indiaDate(new Date(Date.now() + 7 * 864e5)), day = new Date(`${choice.slotDate}T12:00:00Z`).toLocaleDateString('en-US', { weekday: 'short', timeZone: 'UTC' });
  if (choice.slotDate < today || choice.slotDate > last) throw bad('Choose a pickup day within the next 7 days', 'slot_unavailable');
  if (!v.openDays.includes(day) || v.holidays.includes(choice.slotDate)) throw bad(`${v.shop} is closed that day`, 'slot_unavailable');
  // Serialises bookings for one shop, so the last place in a slot is given once.
  await c.q('SELECT pg_advisory_xact_lock(hashtext($1))', [`slot:${v.id}`]);
  const used = (await c.one<{ n: number }>(`SELECT (SELECT count(*) FROM sub_orders WHERE vendor_id = $1 AND slot = $2 AND slot_date = $3 AND status IN ('awaiting','accepted','preparing','ready_pickup'))
    + (SELECT count(*) FROM checkout_shops s JOIN checkouts k ON k.id = s.checkout_id WHERE s.vendor_id = $1 AND s.slot = $2 AND s.slot_date = $3 AND k.status = 'Open' AND k.expires_at > now()) AS n`, [v.id, choice.slot, choice.slotDate]))!.n;
  if (used >= v.slotCapacity) throw clash(`That time at ${v.shop} is full`, 'slot_full');
}

/** Checks a coupon and shares its discount between the shops it covers. */
export async function couponSplit(c: Db, customerId: string, code: string | undefined, shops: { vendorId: string; goods: number; making: number }[]) {
  let platformOff = shops.map(() => 0), vendorOff = shops.map(() => 0);
  if (code) {
    const k = await c.one('SELECT * FROM coupons WHERE code = $1 AND active AND ends_at > now()', [code]);
    if (!k) throw bad('That coupon is not valid', 'coupon_invalid');
    if (k.used >= k.useLimit) throw bad('That coupon has been fully used', 'coupon_used_up');
    if ((await c.one<{ n: number }>('SELECT count(*) AS n FROM orders WHERE customer_id = $1 AND coupon = $2', [customerId, k.code]))!.n >= k.perCustomer) throw bad('You have already used this coupon', 'coupon_used_up');
    const applies = shops.map((s) => !k.vendorId || k.vendorId === s.vendorId);
    const goods = shops.map((s, i) => applies[i] ? s.goods : 0), sum = goods.reduce((a, b) => a + b, 0);
    if (!sum) throw bad('That coupon does not cover anything in your bag', 'coupon_invalid');
    if (sum < k.minGoods) throw bad(`Add ${rupees(k.minGoods - sum)} more to use this coupon`, 'coupon_minimum');
    const off = k.amountOff !== null ? splitDiscount(Math.min(k.amountOff, sum), goods) : shops.map((s, i) => applies[i] ? Math.round(s.making * k.makingPctOff / 100) : 0);
    if (k.fundedBy === 'Vendor') vendorOff = off; else platformOff = off;
  }
  return { platformOff, vendorOff };
}

export async function openCheckout(c: Db, customerId: string, input: { shops: ShopChoice[]; addressId?: number; coupon?: string }) {
  const me = found(await c.one('SELECT status FROM customers WHERE id = $1 FOR UPDATE', [customerId]), 'Customer');
  if (me.status !== 'Active') throw new ApiError(403, 'account_suspended', 'Your account cannot place new orders. Contact support.');
  const old = await c.one("SELECT id FROM checkouts WHERE customer_id = $1 AND status = 'Open'", [customerId]);
  if (old) await closeCheckout(c, old.id, 'Cancelled');

  const timers = await setting<Timers>('timers', c), money = await setting<MoneyConfig>('money', c), platform = await setting('platform', c);
  const { rates, setAt, complete } = await currentRates(c);
  const items = await c.q(`SELECT i.sku, i.qty, v.label, p.*, k.commission_pct AS category_pct, s.shop, s.status AS shop_status, s.taking_orders, s.commission_pct AS shop_pct FROM cart_items i JOIN variants v USING (sku) JOIN products p ON p.id = v.product_id
    JOIN categories k ON k.name = p.category JOIN vendors s ON s.id = p.vendor_id WHERE i.customer_id = $1 ORDER BY i.at`, [customerId]);
  if (!items.length) throw bad('Your bag is empty', 'empty_bag');
  if (items.some((i) => i.metal !== 'Imitation') && (!complete || !setAt || Date.now() - setAt.getTime() > timers.rateMaxHours * 36e5)) throw new ApiError(503, 'rates_out_of_date', "Today's metal rates are not set yet. Try again shortly.");
  for (const i of items) {
    if (i.status !== 'Active') throw clash(`${i.name} is no longer for sale. Remove it to continue.`, 'not_for_sale');
    if (i.shopStatus !== 'Active' || !i.takingOrders) throw clash(`${i.shop} is not taking orders right now`, 'shop_closed');
  }

  const shops: { v: Row; choice: ShopChoice; items: Row[]; goods: number; making: number; pct: number }[] = [];
  for (const id of [...new Set(items.map((i) => i.vendorId as string))].sort()) {
    const v = (await c.one('SELECT * FROM vendors WHERE id = $1', [id]))!, choice = input.shops.find((s) => s.vendorId === id);
    if (!choice) throw bad(`Choose pickup or delivery for ${v.shop}`, 'fulfilment_needed');
    if (choice.mode === 'Pickup' ? !v.pickup : !v.delivery) throw bad(`${v.shop} does not offer ${choice.mode.toLowerCase()}`, 'fulfilment_unavailable');
    if (choice.mode === 'Pickup') await checkSlot(c, v, choice);
    const mine = items.filter((i) => i.vendorId === id);
    for (const i of mine) { i.price = pricePiece(toPiece(i), rates); i.rate = rateOf(i.metal, rates); }
    const goods = mine.reduce((a, i) => a + i.price.total * i.qty, 0);
    // A shop's own rate wins over the category rate, which wins over the standard rate.
    const pct = mine.reduce((a, i) => a + (v.commissionPct ?? i.categoryPct ?? money.commissionPct) * i.price.total * i.qty, 0) / goods;
    shops.push({ v, choice, items: mine, goods, making: mine.reduce((a, i) => a + i.price.making * i.qty, 0), pct });
  }
  let address: Row | null = null;
  if (shops.some((s) => s.choice.mode === 'Delivery')) {
    const a: Row = found(await c.one('SELECT name, line, area, pin, phone FROM addresses WHERE id = $1 AND customer_id = $2', [input.addressId ?? 0, customerId]), 'Delivery address');
    address = a;
    if (!a.pin.startsWith(platform.pinPrefix)) throw bad(`We deliver in ${platform.city} only for now`, 'outside_delivery_area');
  }

  const { platformOff, vendorOff } = await couponSplit(c, customerId, input.coupon, shops.map((s) => ({ vendorId: s.v.id, goods: s.goods, making: s.making })));
  const delivery = shops.map((s) => s.choice.mode === 'Delivery' ? platform.deliveryFee as number : 0);
  const add = (a: number[]) => a.reduce((x, y) => x + y, 0);
  const goods = add(shops.map((s) => s.goods)), discount = add(platformOff) + add(vendorOff), total = goods - discount + add(delivery);
  const ch = (await c.one(`INSERT INTO checkouts (customer_id, goods, discount, delivery, total, coupon, address, money_rules, expires_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8, now() + make_interval(mins => $9)) RETURNING id, expires_at`,
    [customerId, goods, discount, add(delivery), total, input.coupon ?? null, address && JSON.stringify(address), JSON.stringify(money), timers.checkoutMin]))!;
  for (const [i, s] of shops.entries()) {
    await c.q('INSERT INTO checkout_shops VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)', [ch.id, s.v.id, s.choice.mode, s.choice.mode === 'Pickup' ? s.choice.slot : null, s.choice.mode === 'Pickup' ? s.choice.slotDate : null, s.goods, s.making, vendorOff[i], platformOff[i], delivery[i], s.pct]);
    for (const l of s.items) await c.q('INSERT INTO checkout_lines (checkout_id, vendor_id, sku, qty, rate, price, unit_total) VALUES ($1,$2,$3,$4,$5,$6,$7)', [ch.id, s.v.id, l.sku, l.qty, l.rate, JSON.stringify(l.price), l.price.total]);
  }
  await hold(c, ch.id, items.map((i) => ({ sku: i.sku, qty: i.qty, metal: i.metal, name: i.name })));
  return { id: ch.id as string, expiresAt: ch.expiresAt as Date, goods, discount, delivery: add(delivery), total, needsPan: total > panAbove,
    shops: shops.map((s, i) => ({ shop: s.v.shop, ...s.choice, goods: s.goods, discount: platformOff[i] + vendorOff[i], delivery: delivery[i], items: s.items.map((l) => ({ sku: l.sku, name: l.name, label: l.label, qty: l.qty, price: l.price })) })) };
}

/** Turns a paid checkout into orders. Called only after the gateway's signed message is verified. */
export async function placeOrder(c: Db, payment: Row) {
  const ch = (await c.one('SELECT * FROM checkouts WHERE id = $1 FOR UPDATE', [payment.checkoutId]))!;
  if (ch.status !== 'Open') {
    // Paid too late, or paid twice. The pieces may be gone, so the money goes back.
    await c.q("UPDATE payments SET status = 'Refund due' WHERE id = $1", [payment.id]);
    await c.q("INSERT INTO refunds (payment_id, amount, reason) VALUES ($1,$2,'Payment arrived after the checkout closed')", [payment.id, payment.amount]);
    await notify(c, 'customer', ch.customerId, 'Late payment', { amount: rupees(payment.amount) });
    return null;
  }
  const timers = await setting<Timers>('timers', c);
  await c.q("UPDATE checkouts SET status = 'Paid' WHERE id = $1", [ch.id]);
  const order = (await c.one('INSERT INTO orders (customer_id, checkout_id, payment_id, coupon, total, method) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *', [ch.customerId, ch.id, payment.id, ch.coupon, ch.total, payment.method]))!;
  if (ch.coupon) await c.q('UPDATE coupons SET used = least(use_limit, used + 1) WHERE code = $1', [ch.coupon]);
  const shops = await c.q('SELECT * FROM checkout_shops WHERE checkout_id = $1 ORDER BY vendor_id', [ch.id]);
  for (const [i, s] of shops.entries()) {
    const id = `${order.id}-${String.fromCharCode(65 + i)}`;
    const m = settle({ goods: s.goods, making: s.making, vendorDiscount: s.vendorDiscount, platformDiscount: s.platformDiscount, delivery: s.delivery, productGstPct: jewelleryGstPct }, ch.moneyRules, s.commissionPct);
    await c.q(`INSERT INTO sub_orders (id, order_id, vendor_id, mode, slot, slot_date, address, goods, making, vendor_discount, platform_discount, delivery, customer_pays, commission_pct, commission_base, commission, commission_gst, gateway_fee, gateway_paid_by, tds, tcs, vendor_net, platform_net, respond_by)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23, now() + make_interval(mins => $24))`,
      [id, order.id, s.vendorId, s.mode, s.slot, s.slotDate, s.mode === 'Delivery' ? JSON.stringify(ch.address) : null, s.goods, s.making, s.vendorDiscount, s.platformDiscount, s.delivery, m.customerPays, s.commissionPct, m.commissionBase, m.commission, m.commissionGst, m.gatewayFee, ch.moneyRules.gatewayPaidBy, m.tds, m.tcs, m.vendorNet, m.platformNet, timers.respondMin]);
    for (const l of await c.q('SELECT l.*, v.label, v.gem, p.id AS product_id, p.name, p.kind, p.metal, p.weight_mg, p.making_pct, p.diamond FROM checkout_lines l JOIN variants v USING (sku) JOIN products p ON p.id = v.product_id WHERE l.checkout_id = $1 AND l.vendor_id = $2 ORDER BY l.sku', [ch.id, s.vendorId])) {
      await c.q('UPDATE variants SET held = held - $2, on_hand = on_hand - $2 WHERE sku = $1', [l.sku, l.qty]);
      const sold = await c.q("UPDATE pieces SET state = 'Sold' WHERE checkout_id = $1 AND sku = $2 AND state = 'Held' RETURNING huid, certificate", [ch.id, l.sku]);
      await c.q('INSERT INTO order_lines (sub_order_id, product_id, sku, name, label, gem, kind, metal, weight_mg, making_pct, diamond, rate, price, unit_total, qty, huids, certificates) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)',
        [id, l.productId, l.sku, l.name, l.label, l.gem, l.kind, l.metal, l.weightMg, l.makingPct, l.diamond && JSON.stringify(l.diamond), l.rate, JSON.stringify(l.price), l.unitTotal, l.qty, sold.map((p) => p.huid), sold.map((p) => p.certificate).filter(Boolean)]);
      await c.q("INSERT INTO stock_moves (sku, change, kind, reason, huid, by_whom) VALUES ($1,$2,'Sale',$3,$4,'System')", [l.sku, -l.qty, `Order ${id}`, sold.map((p) => p.huid).join(', ') || null]);
    }
    await say(c, id, 'Payment confirmed by gateway. Stock deducted.', 'System');
    await notify(c, 'vendor', s.vendorId, 'New order', { order: id, minutes: timers.respondMin }, id);
  }
  await c.q('DELETE FROM cart_items WHERE customer_id = $1 AND sku IN (SELECT sku FROM checkout_lines WHERE checkout_id = $2)', [ch.customerId, ch.id]);
  return order;
}

// Order steps ----------------------------------------------------------------

export async function lockSub(c: Db, id: string, owner: { vendorId?: string; customerId?: string } = {}) {
  const s = await c.one('SELECT s.*, o.customer_id, o.payment_id, v.shop FROM sub_orders s JOIN orders o ON o.id = s.order_id JOIN vendors v ON v.id = s.vendor_id WHERE s.id = $1 FOR UPDATE OF s', [id]);
  if (!s || (owner.vendorId && s.vendorId !== owner.vendorId) || (owner.customerId && s.customerId !== owner.customerId)) throw gone('Order');
  return s;
}
export function mustBe(s: Row, ...from: SubStatus[]) { if (!from.includes(s.status)) throw clash(`This order is already "${statusLabel[s.status as SubStatus]}"`, 'wrong_status'); }

export async function step(c: Db, s: Row, to: SubStatus, text: string, by: string) {
  await c.q('UPDATE sub_orders SET status = $2 WHERE id = $1', [s.id, to]); await say(c, s.id, text, by);
}
/** Ends an order before the customer has it, and starts the refund. */
export async function endOrder(c: Db, s: Row, to: SubStatus, reason: string, by: string, putBack: boolean) {
  await c.q("UPDATE sub_orders SET status = $2, reason = $3, payout = 'Not due', code_encrypted = NULL WHERE id = $1", [s.id, to, reason]);
  if (putBack) await restock(c, s.id, `${statusLabel[to]}: ${s.id}`, by);
  await say(c, s.id, `${statusLabel[to]}: ${reason}. ${putBack ? 'Stock restored. ' : ''}Refund started.`, by);
  await refundSub(c, s, reason);
  if (by !== s.shop) await notify(c, 'vendor', s.vendorId, 'Order ended', { order: s.id, reason }, s.id);
}
export async function refundSub(c: Db, s: Row, reason: string) {
  await c.q('INSERT INTO refunds (sub_order_id, payment_id, amount, reason) VALUES ($1,$2,$3,$4) ON CONFLICT (sub_order_id) DO NOTHING', [s.id, s.paymentId, s.customerPays, reason]);
  await notify(c, 'customer', s.customerId, 'Refund started', { order: s.id, amount: rupees(s.customerPays), shop: s.shop, reason }, s.id);
}
export async function giveCode(c: Db, s: Row) {
  const code = sixDigits();
  await c.q('UPDATE sub_orders SET code_encrypted = $2, code_attempts = 0 WHERE id = $1', [s.id, encrypt(code)]);
  await notify(c, 'customer', s.customerId, s.mode === 'Pickup' ? 'Pickup code' : 'Delivery code', { order: s.id, shop: s.shop, code: '{code}' }, s.id); // the worker fills in the code, so it is never stored in plain text
}
export const readCode = (s: Row) => s.codeEncrypted ? decrypt(s.codeEncrypted) : null;

/** Returns the problem instead of throwing, so the failed attempt is still saved. */
export async function tryCode(c: Db, s: Row, code: string): Promise<string | null> {
  if (s.codeAttempts >= 5) return 'Too many wrong codes. Contact support to finish this handover.';
  if (same(readCode(s) ?? '', code)) return null;
  await c.q('UPDATE sub_orders SET code_attempts = code_attempts + 1 WHERE id = $1', [s.id]);
  const left = 4 - s.codeAttempts;
  return left > 0 ? `That code is wrong. ${left} ${left === 1 ? 'try' : 'tries'} left.` : 'Too many wrong codes. Contact support to finish this handover.';
}
export async function complete(c: Db, s: Row, text: string, by: string) {
  await c.q("UPDATE sub_orders SET status = 'completed', completed_at = now(), payout = 'On hold', code_encrypted = NULL WHERE id = $1", [s.id]);
  await say(c, s.id, text, by);
  await notify(c, 'customer', s.customerId, 'Order completed', { order: s.id, shop: s.shop }, s.id);
}
export async function acceptReturn(c: Db, s: Row, by: string) {
  await c.q("UPDATE sub_orders SET status = 'returned', payout = 'Not due' WHERE id = $1", [s.id]);
  await c.q("UPDATE returns SET status = 'Accepted' WHERE sub_order_id = $1", [s.id]);
  await restock(c, s.id, `Weight, hallmark and tag checked: ${s.id}`, by);
  await say(c, s.id, 'Return accepted. Stock restored, refund started.', by); await refundSub(c, s, 'Returned');
}

// Reading orders -------------------------------------------------------------

/** What each side may see. Vendors get a first name only, and never the code or the marketplace's own margin. */
export async function subView(c: Db, s: Row, side: 'customer' | 'vendor' | 'staff') {
  const lines = await c.q('SELECT id, product_id, sku, name, label, gem, kind, metal, weight_mg, making_pct, diamond, rate, price, unit_total, qty, huids, certificates FROM order_lines WHERE sub_order_id = $1 ORDER BY id', [s.id]);
  const events = await c.q(`SELECT text, at${side === 'staff' ? ', by_whom' : ''} FROM order_events WHERE sub_order_id = $1 ORDER BY id`, [s.id]);
  const refund = await c.one('SELECT amount, status, reason, sent_at FROM refunds WHERE sub_order_id = $1', [s.id]), ret = await c.one('SELECT reason, photos, status, note, at FROM returns WHERE sub_order_id = $1', [s.id]);
  const base = { id: s.id, orderId: s.orderId, status: s.status, statusLabel: statusLabel[s.status as SubStatus], mode: s.mode, slot: s.slot, slotDate: s.slotDate, reason: s.reason, placedAt: s.placedAt, lines, events, refund: refund ?? null, return: ret ?? null };
  const paid = { goods: s.goods, discount: s.vendorDiscount + s.platformDiscount, delivery: s.delivery, customerPays: s.customerPays };
  if (side === 'customer') return { ...base, ...paid, reviewed: !!(await c.one('SELECT 1 FROM reviews WHERE sub_order_id = $1', [s.id])), address: s.address, courierRef: s.courierRef, code: readCode(s), shop: await c.one('SELECT id, shop, area, address, hours, lat, lng FROM vendors WHERE id = $1', [s.vendorId]) };
  const money = { goods: s.goods, making: s.making, vendorDiscount: s.vendorDiscount, platformDiscount: s.platformDiscount, delivery: s.delivery, commissionPct: s.commissionPct, commission: s.commission, commissionGst: s.commissionGst, gatewayFee: s.gatewayPaidBy === 'vendor' ? s.gatewayFee : 0, tds: s.tds, tcs: s.tcs, vendorNet: s.vendorNet };
  const who = (await c.one('SELECT id, name, phone FROM customers WHERE id = $1', [s.customerId]))!;
  const shared = { ...base, respondBy: s.respondBy, courierRef: s.courierRef, payout: s.payout, batchId: s.batchId, money };
  if (side === 'vendor') return { ...shared, customer: who.name.split(' ')[0] || 'Customer', address: s.mode === 'Delivery' ? s.address : null };
  return { ...shared, vendorId: s.vendorId, shop: s.shop, customer: who, address: s.address, customerPays: s.customerPays, platformNet: s.platformNet, codeAttempts: s.codeAttempts };
}
/** Shop orders with their pieces, in one query. Never includes the handover code. */
export const fullSubs = (c: Db, ids: string[], by: 'order_id' | 'id' = 'order_id') => c.q(`SELECT s.id, s.order_id, s.vendor_id, v.shop, s.status, s.mode, s.slot, s.slot_date, s.address, s.goods, s.making, s.vendor_discount, s.platform_discount, s.delivery, s.customer_pays, s.commission_pct, s.commission_base, s.commission, s.commission_gst,
  s.gateway_fee, s.tds, s.tcs, s.vendor_net, s.platform_net, s.reason, s.courier_ref, s.placed_at, s.respond_by, s.completed_at, s.payout, s.batch_id,
  (SELECT jsonb_agg(jsonb_build_object('id', l.id, 'productId', l.product_id, 'name', l.name, 'sku', l.sku, 'label', l.label, 'gem', l.gem, 'kind', l.kind, 'metal', l.metal, 'weightMg', l.weight_mg, 'rate', l.rate, 'price', l.price, 'unitTotal', l.unit_total, 'qty', l.qty, 'huids', l.huids, 'certificates', l.certificates) ORDER BY l.id) FROM order_lines l WHERE l.sub_order_id = s.id) AS lines,
  (SELECT jsonb_agg(jsonb_build_object('at', e.at, 'text', e.text) ORDER BY e.id) FROM order_events e WHERE e.sub_order_id = s.id) AS events,
  (SELECT jsonb_build_object('id', f.id, 'status', f.status) FROM refunds f WHERE f.sub_order_id = s.id) AS refund, (SELECT jsonb_build_object('status', r.status, 'reason', r.reason, 'note', r.note) FROM returns r WHERE r.sub_order_id = s.id) AS return
  FROM sub_orders s JOIN vendors v ON v.id = s.vendor_id WHERE s.${by} = ANY($1) ORDER BY s.placed_at DESC, s.id`, [ids]);
/** The same, without what a shop must not see: the marketplace's margin and the customer's full name or phone. */
export async function shopSubs(c: Db, ids: string[]) {
  const names = await c.q("SELECT s.id, coalesce(nullif(split_part(c.name, ' ', 1), ''), 'Customer') AS customer, s.gateway_paid_by FROM sub_orders s JOIN orders o ON o.id = s.order_id JOIN customers c ON c.id = o.customer_id WHERE s.id = ANY($1)", [ids]);
  return (await fullSubs(c, ids, 'id')).map(({ platformNet: _p, commissionBase: _b, customerPays: _c, ...s }) => { const n = names.find((x) => x.id === s.id)!; return { ...s, gatewayFee: n.gatewayPaidBy === 'vendor' ? s.gatewayFee : 0, customer: n.customer } as Row; });
}
export const subSelect = 'SELECT s.*, o.customer_id, o.payment_id, v.shop FROM sub_orders s JOIN orders o ON o.id = s.order_id JOIN vendors v ON v.id = s.vendor_id';
