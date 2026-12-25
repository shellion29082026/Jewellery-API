/** Runs against a real PostgreSQL. Set TEST_DATABASE_URL to an empty database whose name ends in _test. */
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { readFile, rm } from 'node:fs/promises';
const url = process.env.TEST_DATABASE_URL ?? 'postgres://postgres@localhost:5432/jewellery_test';
if (!new URL(url).pathname.endsWith('_test')) throw new Error('The test database name must end in _test, because it is wiped');
process.env.DATABASE_URL = url; process.env.FILES_DIR = '/tmp/jewellery-test-files';

const { pool, db } = await import('../src/db.ts'), { buildApp } = await import('../src/build-app.ts'), { migrate } = await import('../src/migrate.ts'), { seed } = await import('../seed/seed.ts');
const jobs = await import('../src/jobs.ts'), { outbox } = await import('../src/providers.ts'), { sign } = await import('../src/secure.ts'), { pricePiece, settle } = await import('../src/rules.ts');
type J = any; // eslint-disable-line
let app: Awaited<ReturnType<typeof buildApp>>;
const call = async (method: string, path: string, token?: string, body?: unknown, want = 200): Promise<J> => {
  const r = await app.inject({ method: method as 'GET', url: path, headers: token ? { authorization: `Bearer ${token}` } : {}, ...(body === undefined ? {} : { payload: body as object }) });
  assert.equal(r.statusCode, want, `${method} ${path} gave ${r.statusCode}: ${r.body.slice(0, 300)}`);
  return r.headers['content-type']?.toString().includes('json') ? r.json() : r.body;
};
const signIn = async (kind: 'customer' | 'vendor', phone: string) => { const { devCode } = await call('POST', `/auth/${kind}/code`, undefined, { phone }); return (await call('POST', `/auth/${kind}/verify`, undefined, { phone, code: devCode })).token as string; };
const staffIn = async (who: string) => (await call('POST', '/auth/staff/login', undefined, { email: `${who}@example.com`, password: 'sample-password' })).token as string;
let n = 0; const buyer = () => signIn('customer', `98${String(10_000_000 + ++n)}`);
const soon = (() => { for (let i = 1; ; i++) { const d = new Date(Date.now() + i * 864e5); if (d.toLocaleDateString('en-US', { weekday: 'short', timeZone: 'Asia/Kolkata' }) !== 'Sun') return d.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }); } })();
const pickup = (vendorId: string, slot = '11 am to 1 pm') => ({ vendorId, mode: 'Pickup', slot, slotDate: soon });
const stockOf = async (sku: string) => (await db.one('SELECT on_hand, held FROM variants WHERE sku = $1', [sku]))!;
const skuOf = async (id: string) => (await db.one('SELECT v.sku FROM variants v WHERE product_id = $1 AND on_hand - held > 0 ORDER BY on_hand DESC, sku LIMIT 1', [id]))!.sku as string;
const pay = async (t: string, ch: J, extra = {}) => { const p = await call('POST', `/checkouts/${ch.id}/pay`, t, { method: 'UPI', acceptPolicy: true, ...extra }); return { p, done: await call('POST', '/sandbox/pay', t, { gatewayOrderId: p.gatewayOrderId, result: 'paid' }) }; };
const checksFor = (o: J) => o.lines.map((l: J) => ({ lineId: l.id, weightsMg: l.metal === 'Imitation' ? undefined : [l.weightMg + 3], huids: l.huids, certificates: l.certificates }));
let vendor: string, admin: string, finance: string, catalogue: string;

before(async () => {
  await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public'); await migrate(); await seed('sample-password');
  await pool.query("UPDATE vendors SET slot_capacity = 50; UPDATE variants SET on_hand = on_hand + 20 WHERE sku IN (SELECT sku FROM variants v JOIN products p ON p.id = v.product_id WHERE p.metal IN ('925 silver','Imitation'))");
  app = await buildApp({ limits: false });
  [vendor, admin, finance, catalogue] = [await signIn('vendor', '9000000110'), await staffIn('aditi'), await staffIn('nitin'), await staffIn('kiran')];
});
after(async () => { await app.close(); await pool.end(); await rm('/tmp/jewellery-test-files', { recursive: true, force: true }); });

test('the money rules are the same file the admin panel uses', async (t) => {
  const theirs = await readFile(new URL('../../admin/src/rules.ts', import.meta.url), 'utf8').catch(() => null);
  if (theirs === null) return t.skip('the admin panel is not in this folder');
  assert.equal(await readFile(new URL('../src/rules.ts', import.meta.url), 'utf8'), theirs);
});

test('the price used for sorting always equals the price charged', async () => {
  const { rates } = await (await import('../src/orders.ts')).currentRates(db);
  for (const p of await db.q('SELECT * FROM priced_products')) assert.equal(p.price, pricePiece(p as J, rates).total, p.name);
});

test('shoppers see only pieces for sale, and filters work', async () => {
  const all = await call('GET', '/products?limit=100'); assert.ok(all.total > 15);
  assert.equal((await db.one("SELECT count(*) AS n FROM products WHERE id = ANY($1) AND status <> 'Active'", [all.items.map((p: J) => p.id)]))!.n, 0);
  assert.ok((await call('GET', '/products?type=Imitation')).items.every((p: J) => p.metal === 'Imitation'));
  const cheap = (await call('GET', '/products?sort=price&limit=100')).items.map((p: J) => p.price); assert.deepEqual(cheap, [...cheap].sort((a, b) => a - b));
  assert.ok((await call('GET', '/products?q=jhumka%20silver')).items.length >= 1);
  await call('GET', '/products/P217', undefined, undefined, 404); // still waiting for approval
  const d = await call('GET', '/products/P225'); assert.equal(d.diamond.origin, 'Natural'); assert.equal(d.price.gst, Math.round((d.price.total - d.price.gst) * 0.03)); assert.equal(d.note, undefined);
});

test('a full pickup order: hold, pay, accept, check, collect with the code, review', async () => {
  const t = await buyer(), sku = await skuOf('P225'), before = await stockOf(sku);
  await call('PUT', `/cart/${sku}`, t, { qty: 1 });
  assert.equal((await call('POST', '/cart/coupon', t, { code: 'firstlook' })).discount, 50000); await call('POST', '/cart/coupon', t, { code: 'NOPE' }, 400);
  const ch = await call('POST', '/checkouts', t, { shops: [pickup('V101')], coupon: 'FIRSTLOOK' });
  assert.equal(ch.total, ch.goods - 50000); assert.deepEqual(await stockOf(sku), { onHand: before.onHand, held: before.held + 1 });
  const { p, done } = await pay(t, ch); assert.equal(p.amount, ch.total); assert.match(done.orderId, /^SM\d+$/);
  assert.deepEqual(await stockOf(sku), { onHand: before.onHand - 1, held: before.held });
  const o = await call('GET', `/orders/${done.orderId}`, t), id = o.shops[0].id; assert.equal(o.shops[0].status, 'awaiting'); assert.equal(o.shops[0].lines[0].huids.length, 1); assert.equal(o.shops[0].lines[0].certificates.length, 1);

  let v = await call('GET', `/vendor/orders/${id}`, vendor);
  const want = settle({ goods: ch.goods, vendorDiscount: 0, platformDiscount: 50000, delivery: 0, productGstPct: 3 }, { commissionPct: 2, basis: 'after_discount', gstOnFeesPct: 18, gatewayPct: 2, gatewayPaidBy: 'vendor', tdsPct: 0.1, tcsPct: 0.5 });
  assert.equal(v.money.commission, Math.round(ch.goods * 0.02), '2% of the whole bill'); assert.equal(v.money.vendorNet, want.vendorNet); assert.equal(v.code, undefined); assert.equal(v.platformNet, undefined);
  const list = (await call('GET', '/vendor/orders?full=true', vendor)).items; assert.ok(list.length > 5); for (const secret of ['platformNet', 'customerPays', 'codeEncrypted', 'commissionBase']) assert.equal(list[0][secret], undefined);
  await call('POST', `/vendor/orders/${id}/prepare`, vendor, undefined, 409); // not accepted yet
  await call('POST', `/vendor/orders/${id}/accept`, vendor); v = await call('POST', `/vendor/orders/${id}/prepare`, vendor);
  const good = checksFor(v);
  assert.equal((await call('POST', `/vendor/orders/${id}/ready`, vendor, { packed: true, checks: [{ ...good[0], weightsMg: [v.lines[0].weightMg + 11] }] }, 400)).error.code, 'weight_mismatch');
  assert.equal((await call('POST', `/vendor/orders/${id}/ready`, vendor, { packed: true, checks: [{ ...good[0], huids: ['ZZZZZZ'] }] }, 400)).error.code, 'huid_mismatch');
  assert.equal((await call('POST', `/vendor/orders/${id}/ready`, vendor, { packed: true, checks: [{ ...good[0], certificates: ['OTHER'] }] }, 400)).error.code, 'certificate_mismatch');
  await call('POST', `/vendor/orders/${id}/ready`, vendor, { packed: true, checks: good });

  const code = (await call('GET', `/orders/${o.id}`, t)).shops[0].code; assert.match(code, /^\d{6}$/);
  assert.ok(!JSON.stringify(await call('GET', `/admin/suborders/${id}`, admin)).includes(code), 'staff cannot read the code'); assert.ok(!JSON.stringify(await db.q('SELECT body FROM notifications')).includes(code), 'the code is not stored in plain text');
  await jobs.sendMessages(); assert.ok(outbox.some((m) => m.text.includes(code)), 'the customer is sent the code');
  assert.match((await call('POST', `/vendor/orders/${id}/handover`, vendor, { code: code === '111111' ? '222222' : '111111', idChecked: true }, 400)).error.message, /4 tries left/);
  v = await call('POST', `/vendor/orders/${id}/handover`, vendor, { code, idChecked: true }); assert.equal(v.status, 'completed'); assert.equal(v.payout, 'On hold');

  assert.equal((await call('POST', `/suborders/${id}/review`, t, { productId: 'P225', stars: 5, text: 'Call me on 98765 43210' })).status, 'Held');
  await call('POST', `/suborders/${id}/review`, t, { productId: 'P225', stars: 5 }, 409);
});

test('a shop holiday is kept as that day, and nobody can book a pickup on it', async () => {
  const s = await call('PATCH', '/vendor/shop', vendor, { holidays: [soon] }); assert.deepEqual(s.holidays, [soon]);
  assert.deepEqual((await call('GET', '/shops/V101')).holidays, [soon]);
  const t = await buyer(), p = (await call('GET', '/products?vendorId=V101&inStock=true', t)).items[0], v = (await call('GET', `/products/${p.id}`, t)).variants.find((x: any) => x.inStock > 0);
  await call('PUT', `/cart/${v.sku}`, t, { qty: 1 });
  assert.match((await call('POST', '/checkouts', t, { shops: [pickup('V101')] }, 400)).error.message, /closed that day/);
  await call('PATCH', '/vendor/shop', vendor, { holidays: [] });
});

test('a stock count can be corrected by staff, except for hallmarked gold', async () => {
  const at = async (sku: string) => (await db.one('SELECT on_hand FROM variants WHERE sku = $1', [sku]))!.onHand;
  const silver = (await db.one("SELECT v.sku FROM variants v JOIN products p ON p.id = v.product_id WHERE p.metal = '925 silver' AND v.held = 0 LIMIT 1"))!.sku, gold = (await db.one("SELECT v.sku FROM variants v JOIN products p ON p.id = v.product_id WHERE p.metal = '22K gold' LIMIT 1"))!.sku;
  const n = await at(silver); await call('POST', `/admin/stock/${silver}/correct`, admin, { count: n + 2, reason: 'Counted again' }); assert.equal(await at(silver), n + 2);
  await call('POST', `/admin/stock/${gold}/correct`, admin, { count: 9, reason: 'Counted again' }, 409);
});

test('two people cannot buy the same last piece', async () => {
  const sku = (await db.one("SELECT v.sku FROM variants v JOIN products p ON p.id = v.product_id WHERE p.status = 'Active' AND p.metal LIKE '%gold' AND p.diamond IS NULL AND v.on_hand - v.held > 0 AND p.vendor_id = 'V101' ORDER BY sku LIMIT 1"))!.sku;
  await db.q("UPDATE pieces SET state = 'Removed' WHERE sku = $1 AND state = 'In stock' AND huid <> (SELECT min(huid) FROM pieces WHERE sku = $1 AND state = 'In stock')", [sku]); await db.q('UPDATE variants SET on_hand = held + 1 WHERE sku = $1', [sku]);
  const people = await Promise.all(Array.from({ length: 6 }, buyer)); for (const t of people) await call('PUT', `/cart/${sku}`, t, { qty: 1 });
  const r = await Promise.all(people.map((t) => app.inject({ method: 'POST', url: '/checkouts', headers: { authorization: `Bearer ${t}` }, payload: { shops: [pickup('V101')] } })));
  assert.deepEqual(r.map((x) => x.statusCode).sort(), [200, 409, 409, 409, 409, 409]); assert.equal(r.find((x) => x.statusCode === 409)!.json().error.code, 'out_of_stock');
});

test('one payment, two shops: one rejects, only that part is refunded', async () => {
  const t = await buyer(), a = await skuOf('P222'), b = await skuOf('P209'); await call('PUT', `/cart/${a}`, t, { qty: 2 }); await call('PUT', `/cart/${b}`, t, { qty: 1 });
  const other = (await db.one("SELECT vendor_id, (SELECT phone FROM vendors WHERE id = vendor_id) AS phone FROM products WHERE id = 'P209'"))!;
  const ch = await call('POST', '/checkouts', t, { shops: [pickup('V101'), pickup(other.vendorId)], coupon: 'FIRSTLOOK' }); assert.equal(ch.shops.reduce((s: number, x: J) => s + x.discount, 0), 50000);
  const { done } = await pay(t, ch), o = await call('GET', `/orders/${done.orderId}`, t); assert.equal(o.shops.length, 2); assert.equal(o.shops.reduce((s: number, x: J) => s + x.customerPays, 0), o.total);
  const mine = o.shops.find((s: J) => s.shop.id === 'V101'), theirs = o.shops.find((s: J) => s.shop.id !== 'V101');
  await call('GET', `/vendor/orders/${theirs.id}`, vendor, undefined, 404); await call('POST', `/vendor/orders/${theirs.id}/accept`, vendor, undefined, 404);
  const before = await stockOf(a); await call('POST', `/vendor/orders/${mine.id}/reject`, vendor, { reason: 'Sold in the shop' }); assert.deepEqual(await stockOf(a), before, 'a piece sold over the counter stays off sale');
  await jobs.sendRefunds(); const f = (await db.one('SELECT amount, status FROM refunds WHERE sub_order_id = $1', [mine.id]))!; assert.deepEqual(f, { amount: mine.customerPays, status: 'Refunded' });
  assert.equal(await db.one('SELECT 1 FROM refunds WHERE sub_order_id = $1', [theirs.id]), undefined); assert.equal((await call('GET', `/orders/${o.id}`, t)).status, 'In progress');
});

test('the shop does not answer: refund, stock back, and accepting late fails', async () => {
  const t = await buyer(), sku = await skuOf('P222'), before = await stockOf(sku); await call('PUT', `/cart/${sku}`, t, { qty: 1 });
  const { done } = await pay(t, await call('POST', '/checkouts', t, { shops: [pickup('V101')] })), id = `${done.orderId}-A`;
  await db.q("UPDATE sub_orders SET respond_by = now() - interval '1 second' WHERE id = $1", [id]);
  assert.equal((await call('POST', `/vendor/orders/${id}/accept`, vendor, undefined, 409)).error.code, 'too_late');
  await jobs.expireOrders(); await jobs.expireOrders(); assert.deepEqual(await stockOf(sku), before); assert.equal((await call('GET', `/orders/${done.orderId}`, t)).shops[0].status, 'expired');
});

test('payments: failed, repeated, forged, wrong amount and too late', async () => {
  const t = await buyer(), sku = await skuOf('P222'), before = await stockOf(sku); await call('PUT', `/cart/${sku}`, t, { qty: 1 });
  let ch = await call('POST', '/checkouts', t, { shops: [pickup('V101')] }); const p = await call('POST', `/checkouts/${ch.id}/pay`, t, { method: 'Card', acceptPolicy: true });
  await call('POST', '/sandbox/pay', t, { gatewayOrderId: p.gatewayOrderId, result: 'failed' }); assert.equal((await call('GET', `/checkouts/${ch.id}`, t)).payment.status, 'Failed');
  const hook = (raw: string, s = sign(raw)) => app.inject({ method: 'POST', url: '/webhooks/payments', headers: { 'content-type': 'application/json', 'x-signature': s }, payload: raw });
  const msg = (id: string, amount: number, orderId = p.gatewayOrderId) => JSON.stringify({ id, type: 'payment.captured', data: { orderId, paymentId: `pay_${id}`, amount } });
  assert.equal((await hook(msg('e1', p.amount), 'forged')).statusCode, 401); assert.equal((await hook(msg('e1', p.amount - 1))).statusCode, 422);
  const same = await Promise.all([hook(msg('e2', p.amount)), hook(msg('e2', p.amount)), hook(msg('e2', p.amount))]); assert.ok(same.every((r) => r.statusCode === 200)); assert.equal(same.filter((r) => r.json().orderId).length, 1); assert.equal((await call('GET', '/orders', t)).total, 1);

  await call('PUT', `/cart/${sku}`, t, { qty: 1 }); ch = await call('POST', '/checkouts', t, { shops: [pickup('V101')] }); const late = await call('POST', `/checkouts/${ch.id}/pay`, t, { method: 'UPI', acceptPolicy: true });
  await db.q("UPDATE checkouts SET expires_at = now() - interval '1 second' WHERE id = $1", [ch.id]); await jobs.expireCheckouts(); assert.equal((await stockOf(sku)).held, before.held);
  assert.equal((await hook(msg('e3', late.amount, late.gatewayOrderId))).json().orderId, null); assert.equal((await call('GET', '/orders', t)).total, 1, 'no order for a late payment');
  await jobs.sendRefunds(); assert.equal((await db.one('SELECT status FROM payments WHERE gateway_order_id = $1', [late.gatewayOrderId]))!.status, 'Refunded');
});

test('PAN is needed above ₹2 lakh, stored encrypted, and every look is logged', async () => {
  const t = await buyer(), sku = await skuOf('P202'); await call('PUT', `/cart/${sku}`, t, { qty: 1 }); const v = (await db.one("SELECT vendor_id FROM products WHERE id = 'P202'"))!.vendorId;
  const ch = await call('POST', '/checkouts', t, { shops: [pickup(v)] }); assert.ok(ch.needsPan); assert.equal((await call('POST', `/checkouts/${ch.id}/pay`, t, { method: 'Net banking', acceptPolicy: true }, 400)).error.code, 'pan_needed');
  const { done } = await pay(t, ch, { pan: 'ABCDE1234F' }); assert.ok(!(await db.one('SELECT pan_encrypted FROM checkouts WHERE id = $1', [ch.id]))!.panEncrypted.includes('ABCDE'));
  await call('POST', `/admin/orders/${done.orderId}/pan`, catalogue, { reason: 'curious' }, 403); assert.equal((await call('POST', `/admin/orders/${done.orderId}/pan`, finance, { reason: 'TDS return' })).pan, 'ABCDE1234F'); assert.equal((await db.one("SELECT reason FROM audit_log WHERE action = 'Viewed PAN'"))!.reason, 'TDS return');
});

test('a return goes back only if weight and hallmark match, then pays the customer', async () => {
  const id = (await db.one("SELECT s.id FROM sub_orders s JOIN order_lines l ON l.sub_order_id = s.id WHERE s.vendor_id = 'V101' AND s.status = 'completed' AND s.payout = 'On hold' AND l.metal LIKE '%gold' ORDER BY s.placed_at DESC LIMIT 1"))!.id;
  const who = (await db.one('SELECT c.phone FROM sub_orders s JOIN orders o ON o.id = s.order_id JOIN customers c ON c.id = o.customer_id WHERE s.id = $1', [id]))!, t = await signIn('customer', who.phone);
  await call('POST', `/suborders/${id}/return`, t, { reason: 'Heavier than expected', unworn: true }); const o = await call('GET', `/vendor/orders/${id}`, vendor), ok = { tagAttached: true, billPresent: true };
  await call('POST', `/vendor/orders/${id}/return/accept`, vendor, { ...ok, checks: checksFor(o).map((x: J) => ({ ...x, huids: ['AAAAAA'] })) }, 400);
  assert.equal((await call('POST', `/vendor/orders/${id}/return/accept`, vendor, { ...ok, checks: checksFor(o) })).status, 'returned'); assert.equal((await db.one('SELECT amount FROM refunds WHERE sub_order_id = $1', [id]))!.amount, o.money.goods - o.money.platformDiscount + o.money.delivery);
});

test('metal rates: big jumps need confirming, new prices apply, and old rates stop checkout', async () => {
  const was = await call('GET', '/products/P201'); assert.equal((await call('POST', '/admin/metal-rates', catalogue, { metal: '22K gold', paisePerGram: 12000000 }, 409)).error.code, 'big_change');
  await call('POST', '/admin/metal-rates', finance, { metal: '22K gold', paisePerGram: 1210000 }, 403); await call('POST', '/admin/metal-rates', catalogue, { metal: '22K gold', paisePerGram: 1210000 }); assert.ok((await call('GET', '/products/P201')).price.total > was.price.total);
  await db.q("UPDATE settings SET value = jsonb_set(value, '{rateMaxHours}', '0') WHERE key = 'timers'"); const t = await buyer(), sku = await skuOf('P209'), v = (await db.one("SELECT vendor_id FROM products WHERE id = 'P209'"))!.vendorId; await call('PUT', `/cart/${sku}`, t, { qty: 1 });
  assert.equal((await call('POST', '/checkouts', t, { shops: [pickup(v)] }, 503)).error.code, 'rates_out_of_date'); await db.q("UPDATE settings SET value = jsonb_set(value, '{rateMaxHours}', '24') WHERE key = 'timers'");
});

test('new shop: documents, review, first piece, hallmark rules', async () => {
  const t = await signIn('vendor', '9812345678'); await call('POST', '/vendor/products', t, { name: 'X', category: 'Rings', kind: 'ring', metal: 'Imitation', fixedPrice: 5000 }, 403);
  await call('PUT', '/vendor/application', t, { owner: 'Asha Test', shop: 'Asha Imitations', gstin: '27ABCDE9999F1Z5', sells: ['Imitation'], address: 'Shop 9', area: 'Camp', pin: '411001' });
  const pdf = Buffer.from('%PDF-1.4 sample'), up = async (data: Buffer, type: string, purpose: string, want = 200, who = t) => { const r = await app.inject({ method: 'POST', url: `/files?purpose=${purpose}`, headers: { authorization: `Bearer ${who}`, 'content-type': type }, payload: data }); assert.equal(r.statusCode, want, r.body); return r.json(); };
  await up(Buffer.from('<script>'), 'image/png', 'vendor_document', 400);
  assert.deepEqual((await call('POST', '/vendor/application/submit', t, { acceptTerms: true, detailsTrue: true }, 400)).error.message, 'Add: GST certificate, Owner PAN, Shop licence, Cancelled cheque');
  let last = ''; for (const d of ['GST certificate', 'Owner PAN', 'Shop licence', 'Cancelled cheque']) { last = (await up(pdf, 'application/pdf', 'vendor_document')).id; await call('PUT', `/vendor/documents/${encodeURIComponent(d)}`, t, { fileId: last }); }
  const v = await call('POST', '/vendor/application/submit', t, { acceptTerms: true, detailsTrue: true }); await call('GET', `/files/${last}`, vendor, undefined, 404); await call('GET', `/files/${last}`, undefined, undefined, 404); await call('GET', `/files/${last}`, admin);
  await call('POST', `/admin/vendors/${v.id}/decision`, admin, { decision: 'approve' }, 409); for (const d of v.documents) await call('POST', `/admin/vendors/${v.id}/documents/${encodeURIComponent(d.name)}`, admin, { state: 'Verified' }); await call('POST', `/admin/vendors/${v.id}/decision`, admin, { decision: 'approve' });
  assert.equal((await call('POST', '/vendor/products', t, { name: 'Gold look haar', category: 'Necklaces', kind: 'necklace', metal: 'Imitation', fixedPrice: 189900 }, 400)).error.code, 'imitation_name');
  assert.equal((await call('POST', '/vendor/products', t, { name: 'Haar', category: 'Necklaces', kind: 'necklace', metal: '22K gold', weightMg: 5000, makingPct: 10 }, 400)).error.code, 'type_not_allowed');
  let p = await call('POST', '/vendor/products', t, { name: 'Festive haar', category: 'Necklaces', kind: 'necklace', metal: 'Imitation', fixedPrice: 189900 }); assert.equal(p.price.total, 195597); assert.equal(p.status, 'Pending approval');
  p = await call('POST', `/vendor/products/${p.id}/variants`, t, { label: 'Pearl', gem: '#efe6da' }); await call('POST', `/vendor/stock/${p.variants[0].sku}/add`, t, { count: 5 }); await call('GET', `/products/${p.id}`, undefined, undefined, 404);
  await call('POST', `/admin/products/${p.id}/decision`, catalogue, { decision: 'approve' }); assert.equal((await call('GET', `/products/${p.id}`)).variants[0].inStock, 5);
  const d = (await db.one("SELECT sku FROM variants WHERE product_id = 'P225'"))!.sku; await call('POST', `/vendor/stock/${d}/add`, vendor, { count: 2 }, 400); await call('POST', `/vendor/stock/${d}/add`, vendor, { pieces: [{ huid: 'QQ11QQ' }] }, 400); await call('POST', `/vendor/stock/${d}/add`, vendor, { pieces: [{ huid: 'QQ11QQ', certificate: 'IGI-1' }] });
  assert.equal((await call('POST', `/vendor/stock/${d}/add`, vendor, { pieces: [{ huid: 'QQ22QQ', certificate: 'IGI-1' }] }, 409)).error.code, 'duplicate_piece'); await call('POST', `/vendor/stock/${d}/add`, t, { pieces: [{ huid: 'QQ33QQ', certificate: 'IGI-3' }] }, 404);
});

test('payouts need two people, and only settled money is paid', async () => {
  await jobs.releasePayouts(); const b = await call('POST', '/admin/payouts', finance); assert.ok(b.amount > 0); assert.equal((await call('POST', `/admin/payouts/${b.id}/approve`, finance, undefined, 403)).error.code, 'second_person');
  await call('POST', `/admin/payouts/${b.id}/paid`, finance, { bankRef: 'NEFT1' }, 409); await call('POST', `/admin/payouts/${b.id}/approve`, admin); await call('POST', `/admin/payouts/${b.id}/paid`, finance, { bankRef: 'NEFT1' });
  assert.equal((await db.one("SELECT count(*) AS n FROM sub_orders WHERE batch_id = $1 AND payout <> 'Paid'", [b.id]))!.n, 0); assert.ok((await call('GET', '/vendor/payouts', vendor)).some((x: J) => x.id === b.id)); await call('POST', '/admin/payouts', finance, undefined, 409);
});

test('try-on: consent first, daily limit, private photos, deletion', async () => {
  const t = await buyer(), sku = await skuOf('P222'), jpg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(50)]);
  const send = (who: string) => app.inject({ method: 'POST', url: '/files?purpose=try_on_photo', headers: { authorization: `Bearer ${who}`, 'content-type': 'image/jpeg' }, payload: jpg }); assert.equal((await send(t)).json().error.code, 'consent_needed');
  await call('PUT', '/me/photo-consent', t, { agree: true }); const photo = (await send(t)).json().id; await call('GET', `/files/${photo}`, t); await call('GET', `/files/${photo}`, admin, undefined, 404);
  await call('POST', '/try-ons', t, { sku: await skuOf('P206'), photoId: photo }, 400); // rings are off
  const r = await Promise.all(Array.from({ length: 12 }, () => app.inject({ method: 'POST', url: '/try-ons', headers: { authorization: `Bearer ${t}` }, payload: { sku, photoId: photo } }))); assert.equal(r.filter((x) => x.statusCode === 200).length, 10); assert.equal(r.filter((x) => x.statusCode === 429).length, 2);
  const id = r.find((x) => x.statusCode === 200)!.json().id; for (let i = 0; i < 40 && (await call('GET', `/try-ons/${id}`, t)).status === 'Working'; i++) await new Promise((x) => setTimeout(x, 25)); assert.equal((await call('GET', `/try-ons/${id}`, t)).status, 'Ready');
  await call('PUT', '/me/photo-consent', t, { agree: false }); await jobs.tidy(); await call('GET', `/files/${photo}`, t, undefined, 404); await assert.rejects(readFile(`/tmp/jewellery-test-files/${photo.slice(0, 2)}/${photo}`));
});

test('uploads can live in the database, and timed work needs its secret', async () => {
  await call('GET', '/jobs/run', undefined, undefined, 401);
  const f = (await db.one("INSERT INTO files (owner_kind, owner_id, purpose, mime, bytes) VALUES ('vendor','V101','shop_photo','image/png',3) RETURNING id"))!;
  await db.q('INSERT INTO file_data (id, data) VALUES ($1, $2)', [f.id, Buffer.from([1, 2, 3])]); await db.q('DELETE FROM files WHERE id = $1', [f.id]);
  assert.equal((await db.one('SELECT count(*) AS n FROM file_data'))!.n, 0);
  await jobs.runAll(); await jobs.runAll();
});

test('sign-in: wrong codes, lockout, roles and sign-out', async () => {
  await call('POST', '/auth/customer/code', undefined, { phone: '9899999999' }); const real = outbox.filter((m) => m.to === '9899999999').at(-1)!.text;
  for (let i = 0; i < 5; i++) await call('POST', '/auth/customer/verify', undefined, { phone: '9899999999', code: real === '000000' ? '111111' : '000000' }, 400); await call('POST', '/auth/customer/verify', undefined, { phone: '9899999999', code: real }, 400);
  for (let i = 0; i < 5; i++) await call('POST', '/auth/staff/login', undefined, { email: 'sana@example.com', password: 'wrong' }, 401); await call('POST', '/auth/staff/login', undefined, { email: 'sana@example.com', password: 'sample-password' }, 429);
  const t = await buyer(); for (const [p, w] of [['/admin/orders', t], ['/vendor/orders', t], ['/cart', vendor], ['/admin/finance', catalogue], ['/admin/staff', finance]]) await call('GET', p, w, undefined, 403); await call('GET', '/admin/orders', undefined, undefined, 401);
  await call('POST', '/auth/logout', t, {}); await call('GET', '/me', t, undefined, 401);
  const u = await call('POST', '/admin/staff', admin, { name: 'New Person', email: 'new@example.com', role: 'Support' }), link = outbox.at(-1)!.text.split('token=')[1]; await call('POST', '/auth/staff/password', undefined, { token: link, password: 'a-long-password' }); await call('POST', '/auth/staff/password', undefined, { token: link, password: 'a-long-password' }, 400);
  const nt = (await call('POST', '/auth/staff/login', undefined, { email: 'new@example.com', password: 'a-long-password' })).token; await call('PATCH', `/admin/staff/${u.id}`, admin, { active: false }); await call('GET', '/admin/tickets', nt, undefined, 401);
});

test('history cannot be rewritten, and stock cannot go negative', async () => {
  await assert.rejects(pool.query('UPDATE audit_log SET who = $1', ['x']), /cannot be changed/); await assert.rejects(pool.query('DELETE FROM order_events'), /cannot be changed/); await assert.rejects(pool.query('UPDATE variants SET on_hand = -1'), /never_oversold/);
  assert.deepEqual(await db.q("SELECT v.sku FROM variants v JOIN products p ON p.id = v.product_id WHERE p.metal LIKE '%gold' AND v.on_hand <> (SELECT count(*) FROM pieces x WHERE x.sku = v.sku AND x.state IN ('In stock','Held'))"), [], 'every gold piece has a hallmark ID');
});

test('every read endpoint answers', async () => {
  const c = await signIn('customer', '9000000210'), spec = app.swagger() as J; let done = 0;
  const ids: Record<string, string> = { '/products/{id}': 'P201', '/products/{id}/reviews': 'P201', '/shops/{id}': 'V101', '/admin/customers/{id}': 'C301', '/admin/vendors/{id}': 'V108', '/admin/products/{id}': 'P225', '/admin/orders/{id}': 'SM2140', '/admin/suborders/{id}': 'SM2140-A', '/admin/payouts/{id}': 'B12', '/admin/tickets/{id}': 'T501', '/vendor/products/{id}': 'P201' };
  for (const [path, ops] of Object.entries<J>(spec.paths)) {
    if (!ops.get || path === '/jobs/run') continue; const url = path.includes('{name}') ? path.replace('{name}', 'sales') : path.includes('{') ? (ids[path] ? path.replace('{id}', ids[path]) : null) : path; if (!url) continue;
    await call('GET', url, path.startsWith('/admin') ? admin : path.startsWith('/vendor') ? vendor : c); done++;
  }
  for (const r of ['sales', 'payouts', 'refunds', 'try-on']) assert.match(await call('GET', `/admin/reports/${r}?format=csv`, admin), /^\ufeff"/);
  console.log(`${done} read endpoints checked, ${Object.values<J>(spec.paths).reduce((a, o) => a + Object.keys(o).length, 0)} endpoints in total`);
});

test('a customer can delete their account', async () => { const t = await buyer(), me = await call('GET', '/me', t); await call('DELETE', '/me', t); await call('GET', '/me', t, undefined, 401); assert.deepEqual(await db.one('SELECT phone, status FROM customers WHERE id = $1', [me.id]), { phone: null, status: 'Deleted' }); });
