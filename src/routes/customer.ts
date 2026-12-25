import { afterReply } from '../background.ts';
import type { FastifyInstance } from 'fastify';
import { db, setting, tx, type Row, type Timers } from '../db.ts';
import { ApiError, bad, clash, found, like, Page, page, patchRow, pick, Reason, routes, T, Text, where, type Me } from '../http.ts';
import { closeCheckout, couponSplit, currentRates, endOrder, lockSub, mustBe, notify, openCheckout, step, subSelect, subView, toPiece } from '../orders.ts';
import { payments, storage, tryOn } from '../providers.ts';
import { encrypt } from '../secure.ts';
import { panAbove, parentStatus, pricePiece, rateOf } from '../rules.ts';

const free = "(SELECT coalesce(sum(on_hand - held), 0)::int FROM variants v WHERE v.product_id = p.id AND v.active)";
const cards = `p.id, p.name, p.category, p.subcategory, p.kind, p.type, p.metal, p.weight_mg, p.making_pct, p.stones, p.fixed_price, p.diamond, p.price, p.try_on AND k.try_on AS try_on, p.featured, p.photos, p.vendor_id, s.shop, ${free} AS in_stock, (SELECT gem FROM variants v WHERE v.product_id = p.id ORDER BY sku LIMIT 1) AS gem, (SELECT coalesce(jsonb_agg(jsonb_build_object('sku', v.sku, 'label', v.label, 'gem', v.gem, 'inStock', v.on_hand - v.held) ORDER BY v.sku), '[]') FROM variants v WHERE v.product_id = p.id AND v.active) AS variants`;
const from = 'priced_products p JOIN vendors s ON s.id = p.vendor_id JOIN categories k ON k.name = p.category';
const forSale = "p.status = 'Active' AND s.status = 'Active' AND k.active";
const cust = { as: 'customer' as const };
// Contact details in a review are held for a person to check.
const contact = /(\d[\s-]?){8,}|\S+@\S+|https?:|www\./i;

export default async function (app: FastifyInstance) {
  const shop = routes(app, 'Shop');
  shop.get('/home', { summary: 'Everything the home screen needs' }, async () => {
    const { rates, setAt } = await currentRates(db);
    const [banners, categories, featured, tryOn, platform] = await Promise.all([
      db.q('SELECT id, title, place FROM banners WHERE active ORDER BY id'),
      db.q('SELECT name, photo_tip, try_on FROM categories WHERE active ORDER BY name'),
      db.q(`SELECT ${cards} FROM ${from} WHERE ${forSale} AND p.featured ORDER BY p.id LIMIT 12`),
      setting('tryOn'),
      setting('platform'),
    ]);
    return { rates: { ...rates, setAt }, banners, categories, featured, tryOn: tryOn.on, platform };
  });
  shop.get('/categories', { summary: 'Categories and styles' }, () => db.q(`SELECT c.name, c.photo_tip, c.try_on, coalesce(array_agg(s.name ORDER BY s.name) FILTER (WHERE s.active), '{}') AS styles FROM categories c LEFT JOIN subcategories s ON s.category = c.name WHERE c.active GROUP BY c.name ORDER BY c.name`));
  shop.get('/products', { summary: 'Search, filter and sort pieces', query: T.Object({ q: T.Optional(T.String({ maxLength: 80 })), category: T.Optional(T.String()), style: T.Optional(T.String()), type: T.Optional(pick('Gold and silver', 'Certified diamond', 'Imitation')), metal: T.Optional(T.String()), vendorId: T.Optional(T.String()), maxPrice: T.Optional(T.Integer()), minPrice: T.Optional(T.Integer()), inStock: T.Optional(T.Boolean()), tryOn: T.Optional(T.Boolean()), sort: T.Optional(pick('best', 'price', '-price', 'weight', 'new')), ...Page }) }, ({ query: q }) => {
    const w = where().raw(forSale).add('p.category = ?', q.category).add('p.subcategory = ?', q.style).add('p.type = ?', q.type).add('p.metal = ?', q.metal).add('p.vendor_id = ?', q.vendorId).add('p.price <= ?', q.maxPrice).add('p.price >= ?', q.minPrice);
    if (q.inStock) w.raw(`${free} > 0`); if (q.tryOn) w.raw('p.try_on AND k.try_on');
    for (const word of (q.q ?? '').trim().split(/\s+/).filter(Boolean).slice(0, 6)) w.add("concat_ws(' ', p.name, p.category, p.subcategory, p.type, p.metal, p.diamond->>'origin', s.shop, (SELECT string_agg(v.label || ' ' || v.sku, ' ') FROM variants v WHERE v.product_id = p.id)) ILIKE ?", like(word));
    return page(cards, from, w, { best: 'p.featured DESC, p.id', price: 'p.price, p.id', '-price': 'p.price DESC, p.id', weight: 'nullif(p.weight_mg, 0) NULLS LAST, p.id', new: 'p.created_at DESC, p.id' }[q.sort ?? 'best'], q);
  });
  shop.get('/products/:id', { summary: 'One piece, with today\'s price worked out line by line' }, async ({ params, me }) => {
    const p = found(await db.one(`SELECT p.*, s.shop, s.area, s.hours, s.pickup, s.delivery, s.taking_orders, k.try_on AS category_try_on FROM ${from} WHERE ${forSale} AND p.id = $1`, [params.id]), 'Piece');
    const { rates, setAt } = await currentRates(db);
    if (me?.kind === 'customer') await db.q('INSERT INTO recent_views (customer_id, product_id) VALUES ($1,$2) ON CONFLICT (customer_id, product_id) DO UPDATE SET at = now()', [me.id, p.id]);
    const { note: _n, flag: _f, categoryTryOn, ...open } = p;
    return { ...open, price: pricePiece(toPiece(p), rates), rate: rateOf(p.metal, rates), rateSetAt: setAt, tryOn: p.tryOn && categoryTryOn && (await setting('tryOn')).on, returnDays: (await setting<Timers>('timers')).returnDays,
      variants: await db.q('SELECT sku, label, gem, on_hand - held AS in_stock FROM variants WHERE product_id = $1 AND active ORDER BY sku', [p.id]),
      rating: await db.one("SELECT count(*) AS count, round(avg(stars), 1) AS average FROM reviews WHERE product_id = $1 AND status = 'Published'", [p.id]) };
  });
  shop.get('/products/:id/reviews', { summary: 'Published reviews', query: T.Object(Page) }, ({ params, query }) => page("r.id, r.stars, r.text, r.at, split_part(c.name, ' ', 1) AS name", 'reviews r JOIN customers c ON c.id = r.customer_id', where().raw("r.status = 'Published'").add('r.product_id = ?', params.id), 'r.at DESC', query));
  const rating = "(SELECT round(avg(r.stars), 1) FROM reviews r JOIN products p ON p.id = r.product_id WHERE p.vendor_id = s.id AND r.status = 'Published') AS rating";
  shop.get('/shops', { summary: 'Shops, nearest first when a location is given', query: T.Object({ lat: T.Optional(T.Number({ minimum: -90, maximum: 90 })), lng: T.Optional(T.Number({ minimum: -180, maximum: 180 })), ...Page }) }, ({ query: q }) => {
    const km = q.lat !== undefined && q.lng !== undefined ? `round((6371 * acos(least(1, greatest(-1, cos(radians(${Number(q.lat)})) * cos(radians(s.lat)) * cos(radians(s.lng) - radians(${Number(q.lng)})) + sin(radians(${Number(q.lat)})) * sin(radians(s.lat))))))::numeric, 1)` : 'NULL::numeric';
    return page(`s.id, s.shop, s.area, s.hours, s.pickup, s.delivery, s.taking_orders, s.slots, s.open_days, s.holidays, s.lat, s.lng, ${rating}, ${km} AS km`, 'vendors s', where().raw("s.status = 'Active'"), 'km NULLS LAST, s.shop', q);
  });
  shop.get('/shops/:id', { summary: 'One shop, with pickup times' }, async ({ params }) => found(await db.one(`SELECT s.id, s.shop, s.about, s.area, s.address, s.hours, s.open_days, s.holidays, s.slots, s.pickup, s.delivery, s.taking_orders, s.lat, s.lng, ${rating} FROM vendors s WHERE s.id = $1 AND s.status = 'Active'`, [params.id]), 'Shop'));
  shop.get('/policies', { summary: 'Published policies' }, () => db.q("SELECT name, body, updated_at FROM policies WHERE state = 'Published' ORDER BY name"));

  const r = routes(app, 'Customer');
  r.get('/me', { ...cust, summary: 'Your details' }, ({ me }) => db.one('SELECT id, name, phone, email, area, status, notify, photo_consent_at, joined_at FROM customers WHERE id = $1', [me!.id]));
  r.patch('/me', { ...cust, summary: 'Change your name or notification choices', body: T.Object({ name: T.Optional(Text(80)), area: T.Optional(Text(80)), notify: T.Optional(T.Object({ orders: T.Boolean(), offers: T.Boolean(), rates: T.Boolean() })) }) }, async ({ me, body }) => { const u = (await patchRow(db, 'customers', 'id', me!.id, body, { name: 'name', area: 'area', notify: 'notify' }))!; return { id: u.id, name: u.name, area: u.area, notify: u.notify }; });
  r.del('/me', { ...cust, summary: 'Delete your account. Bills are kept for tax records.' }, ({ me }) => tx(async (c) => {
    if (await c.one("SELECT 1 FROM sub_orders s JOIN orders o ON o.id = s.order_id WHERE o.customer_id = $1 AND s.status IN ('awaiting','accepted','preparing','ready_pickup','ready_dispatch','dispatched','return_requested')", [me!.id])) throw clash('You have an open order. You can delete your account once it is finished.', 'open_orders');
    const open = await c.one("SELECT id FROM checkouts WHERE customer_id = $1 AND status = 'Open' FOR UPDATE", [me!.id]); if (open) await closeCheckout(c, open.id, 'Cancelled');
    await c.q("UPDATE files SET delete_after = now() WHERE owner_kind = 'customer' AND owner_id = $1", [me!.id]);
    for (const t of ['addresses', 'wishlist', 'recent_views', 'cart_items', 'try_ons']) await c.q(`DELETE FROM ${t} WHERE customer_id = $1`, [me!.id]);
    for (const t of ['sessions', 'devices', 'notifications']) await c.q(`DELETE FROM ${t} WHERE kind = 'customer' AND subject_id = $1`, [me!.id]);
    await c.q("UPDATE customers SET name = 'Deleted customer', phone = NULL, email = NULL, area = '', status = 'Deleted', photo_consent_at = NULL WHERE id = $1", [me!.id]);
    return { deleted: true };
  }));

  const Address = T.Object({ name: Text(40), line: Text(200), area: Text(80), pin: T.String({ pattern: '^[1-9][0-9]{5}$' }), phone: T.String({ pattern: '^[6-9][0-9]{9}$' }), isDefault: T.Optional(T.Boolean()) });
  const saveAddress = (me: Me, b: typeof Address.static, id?: string) => tx(async (c) => {
    await c.q('SELECT 1 FROM customers WHERE id = $1 FOR UPDATE', [me.id]);
    const first = !(await c.one('SELECT 1 FROM addresses WHERE customer_id = $1 AND is_default', [me.id])), def = b.isDefault || first;
    if (def) await c.q('UPDATE addresses SET is_default = false WHERE customer_id = $1', [me.id]);
    const v = [me.id, b.name, b.line, b.area, b.pin, b.phone, def];
    return found(id ? await c.one('UPDATE addresses SET name=$2, line=$3, area=$4, pin=$5, phone=$6, is_default = $7 OR is_default WHERE customer_id = $1 AND id = $8 RETURNING *', [...v, Number(id) || 0]) : await c.one('INSERT INTO addresses (customer_id, name, line, area, pin, phone, is_default) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *', v), 'Address');
  });
  r.get('/me/addresses', { ...cust, summary: 'Saved addresses' }, ({ me }) => db.q('SELECT * FROM addresses WHERE customer_id = $1 ORDER BY is_default DESC, id', [me!.id]));
  r.post('/me/addresses', { ...cust, summary: 'Add an address', body: Address }, ({ me, body }) => saveAddress(me!, body));
  r.put('/me/addresses/:id', { ...cust, summary: 'Change an address', body: Address }, ({ me, body, params }) => saveAddress(me!, body, params.id));
  r.del('/me/addresses/:id', { ...cust, summary: 'Delete an address' }, async ({ me, params }) => { found(await db.one('DELETE FROM addresses WHERE id = $1 AND customer_id = $2 RETURNING id', [Number(params.id) || 0, me!.id]), 'Address'); return { deleted: true }; });

  for (const [url, table, what] of [['/me/wishlist', 'wishlist', 'Saved pieces'], ['/me/recent', 'recent_views', 'Recently viewed']]) r.get(url, { ...cust, summary: what }, ({ me }) => db.q(`SELECT ${cards} FROM ${table} w JOIN priced_products p ON p.id = w.product_id JOIN vendors s ON s.id = p.vendor_id JOIN categories k ON k.name = p.category WHERE w.customer_id = $1 AND ${forSale} ORDER BY w.at DESC LIMIT 50`, [me!.id]));
  r.put('/me/wishlist/:id', { ...cust, summary: 'Save a piece' }, async ({ me, params }) => { found(await db.one('SELECT 1 FROM products WHERE id = $1', [params.id]), 'Piece'); await db.q('INSERT INTO wishlist (customer_id, product_id) VALUES ($1,$2) ON CONFLICT DO NOTHING', [me!.id, params.id]); return { saved: true }; });
  r.del('/me/wishlist/:id', { ...cust, summary: 'Remove a saved piece' }, async ({ me, params }) => { await db.q('DELETE FROM wishlist WHERE customer_id = $1 AND product_id = $2', [me!.id, params.id]); return { saved: false }; });

  const bag = async (id: string) => {
    const { rates } = await currentRates(db);
    const items = await db.q(`SELECT i.sku, i.qty, v.label, v.gem, v.on_hand - v.held AS free, p.*, s.shop, s.area, s.pickup, s.delivery, s.slots FROM cart_items i JOIN variants v USING (sku) JOIN products p ON p.id = v.product_id JOIN vendors s ON s.id = p.vendor_id WHERE i.customer_id = $1 ORDER BY s.shop, i.at`, [id]);
    const shops = new Map<string, Row>(); let goods = 0;
    for (const i of items) {
      const price = pricePiece(toPiece(i), rates); goods += price.total * i.qty;
      if (!shops.has(i.vendorId)) shops.set(i.vendorId, { vendorId: i.vendorId, shop: i.shop, area: i.area, pickup: i.pickup, delivery: i.delivery, slots: i.slots, items: [] });
      shops.get(i.vendorId)!.items.push({ sku: i.sku, productId: i.id, name: i.name, kind: i.kind, metal: i.metal, weightMg: i.weightMg, label: i.label, gem: i.gem, qty: i.qty, price, problem: i.status !== 'Active' ? 'No longer for sale' : i.free < i.qty ? (i.free > 0 ? `Only ${i.free} left` : 'Sold out') : null });
    }
    return { goods, needsPan: goods > panAbove, shops: [...shops.values()] };
  };
  r.get('/cart', { ...cust, summary: 'Your bag, grouped by shop' }, ({ me }) => bag(me!.id));
  r.put('/cart/:sku', { ...cust, summary: 'Set how many of a choice you want. 0 removes it.', body: T.Object({ qty: T.Integer({ minimum: 0, maximum: 10 }) }) }, async ({ me, params, body }) => {
    if (!body.qty) await db.q('DELETE FROM cart_items WHERE customer_id = $1 AND sku = $2', [me!.id, params.sku]);
    else {
      const v = found(await db.one("SELECT v.on_hand - v.held AS free FROM variants v JOIN products p ON p.id = v.product_id WHERE v.sku = $1 AND v.active AND p.status = 'Active'", [params.sku]), 'Piece');
      if (v.free < body.qty) throw clash(v.free > 0 ? `Only ${v.free} left` : 'This choice is sold out', 'out_of_stock');
      await db.q('INSERT INTO cart_items (customer_id, sku, qty) VALUES ($1,$2,$3) ON CONFLICT (customer_id, sku) DO UPDATE SET qty = $3', [me!.id, params.sku, body.qty]);
    }
    return bag(me!.id);
  });

  r.post('/cart/coupon', { ...cust, summary: 'What a coupon would take off your bag', limit: 20, body: T.Object({ code: T.String({ maxLength: 12 }) }) }, async ({ me, body }) => {
    const b = await bag(me!.id); if (!b.shops.length) throw bad('Your bag is empty', 'empty_bag');
    const s = await couponSplit(db, me!.id, body.code.toUpperCase(), b.shops.map((x) => ({ vendorId: x.vendorId, goods: x.items.reduce((a: number, i: Row) => a + i.price.total * i.qty, 0), making: x.items.reduce((a: number, i: Row) => a + i.price.making * i.qty, 0) })));
    return { code: body.code.toUpperCase(), discount: [...s.platformOff, ...s.vendorOff].reduce((a, x) => a + x, 0) };
  });

  const k = routes(app, 'Checkout');
  k.post('/checkouts', { ...cust, summary: 'Hold the pieces and freeze prices for 10 minutes', limit: 20, body: T.Object({ shops: T.Array(T.Object({ vendorId: T.String(), mode: pick('Pickup', 'Delivery'), slot: T.Optional(T.String()), slotDate: T.Optional(T.String({ format: 'date' })) }), { minItems: 1, maxItems: 20 }), addressId: T.Optional(T.Integer()), coupon: T.Optional(T.String({ maxLength: 12 })) }) }, ({ me, body }) => tx((c) => openCheckout(c, me!.id, body)));
  k.get('/checkouts/:id', { ...cust, summary: 'Follow a checkout until the payment is confirmed' }, async ({ me, params }) => {
    if (!/^[0-9a-f-]{36}$/.test(params.id)) throw found(undefined, 'Checkout');
    const ch = found(await db.one('SELECT k.id, k.status, k.goods, k.discount, k.delivery, k.total, k.expires_at, o.id AS order_id FROM checkouts k LEFT JOIN orders o ON o.checkout_id = k.id WHERE k.id = $1 AND k.customer_id = $2', [params.id, me!.id]), 'Checkout');
    return { ...ch, payment: (await db.one('SELECT status, method FROM payments WHERE checkout_id = $1 ORDER BY id DESC LIMIT 1', [ch.id])) ?? null };
  });
  k.del('/checkouts/:id', { ...cust, summary: 'Give up a checkout and release the pieces' }, ({ me, params }) => tx(async (c) => { found(await c.one('SELECT id FROM checkouts WHERE id::text = $1 AND customer_id = $2 FOR UPDATE', [params.id, me!.id]), 'Checkout'); return { released: await closeCheckout(c, params.id, 'Cancelled') }; }));
  k.post('/checkouts/:id/pay', { ...cust, summary: 'Start a payment. The order is placed only when the gateway confirms it.', limit: 20, body: T.Object({ method: pick('UPI', 'Card', 'Net banking'), pan: T.Optional(T.String({ pattern: '^[A-Z]{5}[0-9]{4}[A-Z]$' })), acceptPolicy: T.Literal(true) }) }, async ({ me, params, body }) => {
    const ch = found(await db.one('SELECT * FROM checkouts WHERE id::text = $1 AND customer_id = $2', [params.id, me!.id]), 'Checkout');
    if (ch.status !== 'Open' || ch.expiresAt < new Date()) throw clash('The price hold has ended. Go back to your bag.', 'checkout_closed');
    if (ch.total > panAbove && !body.pan && !ch.panEncrypted) throw bad('Enter your PAN. The law asks for it on purchases above ₹2 lakh.', 'pan_needed');
    const o = await payments.createOrder({ reference: ch.id, amount: ch.total });
    if (body.pan) await db.q('UPDATE checkouts SET pan_encrypted = $2 WHERE id = $1', [ch.id, encrypt(body.pan)]);
    await db.q('INSERT INTO payments (checkout_id, gateway, gateway_order_id, method, amount) VALUES ($1,$2,$3,$4,$5)', [ch.id, payments.name, o.id, body.method, ch.total]);
    return { gateway: payments.name, gatewayOrderId: o.id, amount: ch.total, currency: 'INR', expiresAt: ch.expiresAt };
  });

  const o = routes(app, 'Orders');
  const mine = async (id: string, me: Me) => found(await db.one(`${subSelect} WHERE s.id = $1 AND o.customer_id = $2`, [id, me.id]), 'Order');
  o.get('/orders', { ...cust, summary: 'Your orders. full=true adds everything GET /orders/{id} returns.', query: T.Object({ full: T.Optional(T.Boolean()), ...Page }) }, async ({ me, query }) => {
    const p = await page("o.id, o.total, o.method, o.placed_at, (SELECT y.gateway_payment_id FROM payments y WHERE y.id = o.payment_id) AS reference, (SELECT jsonb_agg(jsonb_build_object('id', s.id, 'shop', v.shop, 'status', s.status, 'items', (SELECT jsonb_agg(jsonb_build_object('name', l.name, 'kind', l.kind, 'metal', l.metal, 'gem', l.gem)) FROM order_lines l WHERE l.sub_order_id = s.id)) ORDER BY s.id) FROM sub_orders s JOIN vendors v ON v.id = s.vendor_id WHERE s.order_id = o.id) AS shops", 'orders o', where().add('o.customer_id = ?', me!.id), 'o.placed_at DESC', query);
    if (query.full) { const subs = await db.q(`${subSelect} WHERE s.order_id = ANY($1) ORDER BY s.id`, [p.items.map((x) => x.id)]), views = await Promise.all(subs.map((s) => subView(db, s, 'customer'))); return { ...p, items: p.items.map((x) => { const shops = views.filter((v) => v.orderId === x.id); return { ...x, status: parentStatus(shops.map((s) => s.status)), shops }; }) }; }
    return { ...p, items: p.items.map((x) => ({ ...x, status: parentStatus(x.shops.map((s: Row) => s.status)) })) };
  });
  o.get('/orders/:id', { ...cust, summary: 'One order, with each shop\'s part. Holds the pickup code when it is ready.' }, async ({ me, params }) => {
    const order = found(await db.one('SELECT o.id, o.total, o.method, o.coupon, o.placed_at, p.gateway_payment_id AS reference FROM orders o LEFT JOIN payments p ON p.id = o.payment_id WHERE o.id = $1 AND o.customer_id = $2', [params.id, me!.id]), 'Order');
    const subs = await db.q(`${subSelect} WHERE s.order_id = $1 ORDER BY s.id`, [order.id]);
    return { ...order, status: parentStatus(subs.map((s) => s.status)), shops: await Promise.all(subs.map((s) => subView(db, s, 'customer'))) };
  });
  o.post('/suborders/:id/cancel', { ...cust, summary: 'Cancel one shop\'s part before it is prepared', body: Reason }, async ({ me, params, body }) => { await tx(async (c) => { const s = await lockSub(c, params.id, { customerId: me!.id }); mustBe(s, 'awaiting', 'accepted'); await endOrder(c, s, 'cancelled', body.reason, me!.name, true); }); return subView(db, await mine(params.id, me!), 'customer'); });
  o.post('/suborders/:id/return', { ...cust, summary: 'Ask to return a piece within the return window', body: T.Object({ reason: Text(500), photos: T.Optional(T.Array(T.String({ format: 'uuid' }), { maxItems: 5 })), unworn: T.Literal(true) }) }, async ({ me, params, body }) => {
    await tx(async (c) => {
      const s = await lockSub(c, params.id, { customerId: me!.id }), t = await setting<Timers>('timers', c); mustBe(s, 'completed');
      if (Date.now() - s.completedAt.getTime() > t.returnDays * 864e5 || s.payout !== 'On hold') throw clash(`The ${t.returnDays} day return window has ended`, 'return_window_over');
      const photos = body.photos ?? [];
      if (photos.length !== (await c.q("SELECT 1 FROM files WHERE id = ANY($1) AND owner_kind = 'customer' AND owner_id = $2 AND purpose = 'return_photo'", [photos, me!.id])).length) throw bad('Upload the photos again', 'photo_missing');
      if (await c.one('SELECT 1 FROM returns WHERE sub_order_id = $1', [s.id])) throw clash('A return was already requested for this order', 'already_requested');
      await c.q('INSERT INTO returns (sub_order_id, reason, photos) VALUES ($1,$2,$3)', [s.id, body.reason, photos]);
      await step(c, s, 'return_requested', `Customer asked to return: ${body.reason}`, me!.name); await notify(c, 'vendor', s.vendorId, 'Return requested', { order: s.id, reason: body.reason }, s.id);
    });
    return subView(db, await mine(params.id, me!), 'customer');
  });
  o.post('/suborders/:id/review', { ...cust, summary: 'Review a piece you bought', body: T.Object({ productId: T.String(), stars: T.Integer({ minimum: 1, maximum: 5 }), text: T.Optional(T.String({ maxLength: 1000 })) }) }, async ({ me, params, body }) => {
    const s = await mine(params.id, me!); if (s.status !== 'completed') throw clash('You can review a piece once you have it', 'wrong_status');
    found(await db.one('SELECT 1 FROM order_lines WHERE sub_order_id = $1 AND product_id = $2', [s.id, body.productId]), 'Piece');
    const why = contact.test(body.text ?? '') ? 'Contains contact details' : null;
    const v = await db.one('INSERT INTO reviews (product_id, customer_id, sub_order_id, stars, text, status, why) VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (sub_order_id, product_id) DO NOTHING RETURNING id, stars, text, status', [body.productId, me!.id, s.id, body.stars, body.text ?? '', why ? 'Held' : 'Published', why]);
    if (!v) throw clash('You have already reviewed this piece', 'already_reviewed'); return v;
  });

  const t = routes(app, 'Try-on');
  t.put('/me/photo-consent', { ...cust, summary: 'Agree to, or withdraw, use of your photo. Withdrawing deletes photos and looks.', body: T.Object({ agree: T.Boolean() }) }, ({ me, body }) => tx(async (c) => {
    await c.q(`UPDATE customers SET photo_consent_at = ${body.agree ? 'coalesce(photo_consent_at, now())' : 'NULL'} WHERE id = $1`, [me!.id]);
    if (!body.agree) { await c.q("UPDATE files SET delete_after = now() WHERE owner_kind = 'customer' AND owner_id = $1 AND purpose IN ('try_on_photo','try_on_result')", [me!.id]); await c.q('UPDATE try_ons SET saved = false, photo_id = NULL, result_id = NULL WHERE customer_id = $1', [me!.id]); }
    return { agreed: body.agree };
  }));
  t.post('/try-ons', { ...cust, summary: 'Start a try-on. Follow it at GET /try-ons/{id}.', limit: 20, body: T.Object({ sku: T.String(), photoId: T.String({ format: 'uuid' }) }) }, async ({ me, body }) => {
    const rules = await setting('tryOn'); if (!rules.on) throw new ApiError(503, 'try_on_paused', 'Try-on is paused right now');
    const p = found(await db.one("SELECT p.category, p.photos, p.try_on AND k.try_on AS ok FROM variants v JOIN products p ON p.id = v.product_id JOIN categories k ON k.name = p.category WHERE v.sku = $1 AND p.status = 'Active'", [body.sku]), 'Piece');
    if (!p.ok) throw bad('This piece cannot be tried on yet', 'try_on_unavailable');
    const job = await tx(async (c) => {
      const u = (await c.one('SELECT photo_consent_at FROM customers WHERE id = $1 FOR UPDATE', [me!.id]))!; if (!u.photoConsentAt) throw new ApiError(403, 'consent_needed', 'Agree to photo use first');
      found(await c.one("SELECT 1 FROM files WHERE id = $1 AND owner_kind = 'customer' AND owner_id = $2 AND purpose = 'try_on_photo' AND delete_after > now()", [body.photoId, me!.id]), 'Photo');
      // Failed pictures are free, up to a ceiling that protects the provider bill.
      const n = (await c.one("SELECT count(*) FILTER (WHERE status <> 'Failed') AS used, count(*) AS total FROM try_ons WHERE customer_id = $1 AND at >= date_trunc('day', now() AT TIME ZONE 'Asia/Kolkata') AT TIME ZONE 'Asia/Kolkata'", [me!.id]))!;
      if (n.used >= rules.daily || n.total >= rules.daily * (1 + rules.retries)) throw new ApiError(429, 'try_on_limit', `You have used all ${rules.daily} try-ons for today. They reset at midnight.`);
      return { ...(await c.one('INSERT INTO try_ons (customer_id, sku, photo_id, cost) VALUES ($1,$2,$3,$4) RETURNING id, status, sku', [me!.id, body.sku, body.photoId, rules.costPaise]))!, leftToday: rules.daily - n.used - 1 } as Row;
    });
    afterReply((async () => {
      const start = Date.now();
      try {
        const out = await tryOn.run({ photo: await storage.read(body.photoId), productPhoto: p.photos[0] ? await storage.read(p.photos[0]).catch(() => null) : null, category: p.category });
        let result: string | null = null;
        if (out.image) { result = (await db.one("INSERT INTO files (owner_kind, owner_id, purpose, mime, bytes, delete_after) VALUES ('customer',$1,'try_on_result',$2,$3, now() + make_interval(days => $4)) RETURNING id", [me!.id, out.mime, out.image.length, rules.keepDays]))!.id as string; await storage.save(result, out.image); }
        await db.q("UPDATE try_ons SET status = 'Ready', result_id = $2, provider_ref = $3, ms = $4 WHERE id = $1 AND status = 'Working'", [job.id, result, out.ref, Date.now() - start]);
      } catch (e) { console.error('Try-on failed:', (e as Error).message); await db.q("UPDATE try_ons SET status = 'Failed', error = 'The picture could not be made', ms = $2 WHERE id = $1", [job.id, Date.now() - start]).catch(() => {}); }
    })());
    return job;
  });
  const look = 'SELECT t.id, t.status, t.error, t.sku, t.result_id, t.saved, t.at, v.label, v.gem, p.id AS product_id, p.name, p.kind, p.metal FROM try_ons t JOIN variants v USING (sku) JOIN products p ON p.id = v.product_id';
  t.get('/try-ons/:id', { ...cust, summary: 'Is the picture ready? No resultId means the sample provider is in use.' }, async ({ me, params }) => found(await db.one(`${look} WHERE t.id::text = $1 AND t.customer_id = $2`, [params.id, me!.id]), 'Try-on'));
  t.get('/me/looks', { ...cust, summary: 'Saved looks' }, ({ me }) => db.q(`${look} WHERE t.customer_id = $1 AND t.saved AND t.at > now() - make_interval(days => (SELECT (value->>'keepDays')::int FROM settings WHERE key = 'tryOn')) ORDER BY t.at DESC`, [me!.id]));
  t.put('/try-ons/:id/saved', { ...cust, summary: 'Save or remove a look', body: T.Object({ saved: T.Boolean() }) }, async ({ me, params, body }) => found(await db.one("UPDATE try_ons SET saved = $3 WHERE id::text = $1 AND customer_id = $2 AND status = 'Ready' RETURNING id, saved", [params.id, me!.id, body.saved]), 'Try-on'));
}
