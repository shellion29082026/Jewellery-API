/** Loads the same sample shops, pieces and orders the three apps show. Refuses to touch a database that has data. */
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { production } from '../src/config.ts';
import { pool, tx, type Row } from '../src/db.ts';
import { migrate } from '../src/migrate.ts';
import { encrypt, hashPassword } from '../src/secure.ts';

export async function seed(password: string) {
  const d = JSON.parse(await readFile(new URL('./sample.json', import.meta.url), 'utf8')) as Row;
  const shift = Date.now() - d.now, at = (t: number) => new Date(t + shift), phone = (p: string) => p.replace(/\s/g, ''), j = JSON.stringify;
  await tx(async (c) => {
    if (await c.one('SELECT 1 FROM vendors LIMIT 1')) throw new Error('This database already has data. Use an empty one.');
    const add = (table: string, row: Row) => { const k = Object.keys(row); return c.one(`INSERT INTO ${table} (${k.join(', ')}) ${row.id !== undefined && ['staff', 'reviews'].includes(table) ? 'OVERRIDING SYSTEM VALUE ' : ''}VALUES (${k.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING *`, Object.values(row)); };
    const hashed = await hashPassword(password);
    for (const s of d.staff) await add('staff', { name: s.name, email: s.email, role: s.role, password_hash: hashed });
    for (const [metal, r] of Object.entries(d.rates)) for (const h of metal === '22K gold' ? [...d.rateHistory].reverse() : [{ at: d.now - 48e5, gold22: r }]) await add('metal_rates', { metal, paise_per_gram: h.gold22, set_by: 'Aditi Rane', set_at: at(h.at) });
    for (const x of d.categories) await add('categories', { name: x.name, photo_tip: x.photo, try_on: x.tryOn });
    for (const x of d.subs) await add('subcategories', { category: x.parent, name: x.name });
    for (const x of d.brands) await add('brands', { name: x.name });
    for (const x of d.attributes) await add('attributes', { name: x.name, accepts: x.values, required: x.required });
    for (const x of d.banners) await add('banners', { title: x.title, place: x.place, active: x.on });
    for (const x of d.policies) await add('policies', { name: x.name, body: x.body, state: x.state });
    await add('coupons', { code: 'FIRSTLOOK', label: '₹500 off', amount_off: 50000, min_goods: 99900, funded_by: 'Marketplace', use_limit: 500, used: d.coupons[0].used, ends_at: new Date(Date.now() + 37 * 864e5), active: true });
    await add('coupons', { code: 'MAKING10', label: '10% off making charges', making_pct_off: 10, min_goods: 149900, funded_by: 'Vendor', use_limit: 200, ends_at: new Date(Date.now() + 96 * 864e5) });
    const place: [number, number][] = [[18.5167, 73.8553], [18.5127, 73.8800], [18.5089, 73.8478], [18.5590, 73.7868], [18.5679, 73.9143], [18.5580, 73.8075], [18.5089, 73.9260], [18.5987, 73.7655], [18.5480, 73.9010], [18.6500, 73.7700]];
    for (const [i, v] of (d.vendors as Row[]).entries()) {
      await add('vendors', { id: v.id, shop: v.shop, owner: v.owner, phone: phone(v.phone), address: `Shop ${i + 1}, Sample Lane`, area: v.area, pin: '411030', lat: place[i][0], lng: place[i][1], gstin: `27ABCDE${1000 + i}F1Z5`, sells: v.sells === 'Imitation' ? ['Imitation'] : ['Gold and silver', 'Certified diamonds', 'Imitation'], status: v.status, note: v.note ?? null, commission_pct: v.commission, delivery: v.delivery, payout_account: v.gateway === 'Linked' ? `acc_sample_${v.id}` : null, joined_at: at(v.joined) });
      for (const x of v.docs) await add('vendor_documents', { vendor_id: v.id, name: x.name, state: x.state, reason: x.state === 'Rejected' ? v.note : null });
    }
    for (const p of d.products) {
      await add('products', { id: p.id, vendor_id: p.vendorId, name: p.name, brand: p.brand, category: p.category, subcategory: p.sub, kind: p.kind, metal: p.metal, weight_mg: p.weightMg, making_pct: p.makingPct, stones: p.stones, fixed_price: p.fixedPrice, diamond: p.diamond ? j(p.diamond) : null, status: p.status, note: p.note ?? null, flag: p.flag ?? null, try_on: p.tryOn, featured: p.featured });
      for (const v of p.variants) { await add('variants', { sku: v.sku, product_id: p.id, label: v.color, gem: v.hex, on_hand: v.stock, low_at: v.low }); for (const h of v.huids) await add('pieces', { huid: h, sku: v.sku, certificate: v.certs[h] ?? null }); }
    }
    for (const x of d.customers) await add('customers', { id: x.id, name: x.name, phone: phone(x.phone), email: x.email, area: x.area, status: x.status, joined_at: at(x.joined) });
    await add('payout_batches', { id: 'B12', status: 'Paid', created_by: '2', approved_by: '1', bank_ref: 'NEFT-SAMPLE-0012', created_at: at(d.batches[0].date), paid_at: at(d.batches[0].date) });
    for (const o of d.orders as Row[]) {
      const ok = o.pay === 'Paid', goods = o.subs.reduce((a: number, s: Row) => a + s.goods, 0) || o.total, disc = o.subs.reduce((a: number, s: Row) => a + s.discount, 0);
      const ch = (await add('checkouts', { customer_id: o.customerId, status: ok ? 'Paid' : 'Expired', goods, discount: disc, delivery: o.total - goods + disc, total: o.total, money_rules: j(d.money), created_at: at(o.placed), expires_at: at(o.placed + 6e5) }))!;
      const pay = (await add('payments', { checkout_id: ch.id, gateway: 'sandbox', gateway_order_id: `order_sample_${o.id}`, gateway_payment_id: ok ? o.gatewayRef : null, method: o.method, amount: o.total, status: ok ? 'Paid' : 'Failed', created_at: at(o.placed), paid_at: ok ? at(o.placed) : null, matched_at: o.reconciled && ok ? at(o.placed + 2 * 864e5) : null }))!;
      if (!ok) continue;
      await add('orders', { id: o.id, customer_id: o.customerId, checkout_id: ch.id, payment_id: pay.id, coupon: o.coupon ?? null, total: o.total, method: o.method, placed_at: at(o.placed) });
      for (const s of o.subs as Row[]) {
        const m = s.money, had = ['completed', 'return_requested', 'returned'].includes(s.status), l = s.lines[0], home = s.mode === 'Delivery' ? j({ name: 'Home', line: 'Flat 4, Sample Residency', area: 'Kothrud', pin: '411038', phone: '9000000200' }) : null;
        await add('sub_orders', { id: s.id, order_id: o.id, vendor_id: s.vendorId, status: s.status, mode: s.mode, slot: s.mode === 'Pickup' ? '11 am to 1 pm' : null, address: home, goods: s.goods, making: l.parts.making, vendor_discount: 0, platform_discount: s.discount, delivery: s.delivery, customer_pays: m.customerPays, commission_pct: s.vendorId === 'V104' ? 3 : 2, commission_base: m.commissionBase, commission: m.commission, commission_gst: m.commissionGst, gateway_fee: m.gatewayFee, gateway_paid_by: 'vendor', tds: m.tds, tcs: m.tcs, vendor_net: m.vendorNet, platform_net: m.platformNet, reason: s.reason ?? null,
          code_encrypted: ['ready_pickup', 'dispatched'].includes(s.status) ? encrypt('123456') : null, placed_at: at(s.placed), respond_by: at(s.placed + 9e5), ready_at: ['ready_pickup', 'ready_dispatch', 'dispatched'].includes(s.status) ? at(s.placed + 168e5) : null, completed_at: had ? at(s.placed + 9e7) : null, payout: s.settled, batch_id: s.batchId ?? null });
        await add('order_lines', { sub_order_id: s.id, product_id: l.productId, sku: l.sku, name: l.name, label: l.color, gem: l.hex, kind: l.kind, metal: l.metal, weight_mg: l.weightMg, making_pct: d.products.find((p: Row) => p.id === l.productId).makingPct, diamond: j(d.products.find((p: Row) => p.id === l.productId).diamond ?? null) === 'null' ? null : j(d.products.find((p: Row) => p.id === l.productId).diamond), rate: l.rate, price: j(l.parts), unit_total: l.price, qty: l.qty, huids: l.huid ? [l.huid] : [], certificates: l.cert ? [l.cert] : [] });
        if (l.huid) await c.q("INSERT INTO pieces (huid, sku, certificate, state) VALUES ($1,$2,$3,'Sold') ON CONFLICT DO NOTHING", [l.huid, l.sku, l.cert ?? null]);
        for (const e of s.events) await add('order_events', { sub_order_id: s.id, text: e.text, by_whom: e.text.startsWith('Payment') ? 'System' : 'Sample', at: at(e.at) });
        if (s.refund && s.refund !== 'Declined') await add('refunds', { sub_order_id: s.id, payment_id: pay.id, amount: m.customerPays, status: s.refund, reason: s.reason ?? 'No reply from the shop', created_at: at(s.placed + 9e5), sent_at: s.refund === 'Refunded' ? at(s.placed + 9e6) : null });
        if (['return_requested', 'returned'].includes(s.status)) await add('returns', { sub_order_id: s.id, reason: s.reason, status: s.status === 'returned' ? 'Accepted' : 'Requested', at: at(s.placed + 1.04e8) });
      }
    }
    for (const r of d.reviews) await add('reviews', { product_id: r.productId, customer_id: r.customerId, stars: r.stars, text: r.text, status: r.status, why: r.why ?? null, at: at(r.at) });
    for (const m of d.moves) await add('stock_moves', { sku: m.sku, change: m.qty, kind: m.kind, reason: m.reason, by_whom: m.by, review: m.check, at: at(m.at) });
    for (const e of d.expenses) await add('expenses', { category: e.category, note: e.note, amount: e.amount, spent_on: at(e.date), by_whom: e.by });
    for (const t of d.tickets) {
      const kind = t.who === 'Customer' ? 'customer' : 'vendor', who = kind === 'customer' ? d.customers.find((x: Row) => x.name === t.from) : d.vendors.find((x: Row) => x.shop === t.from);
      await add('tickets', { id: t.id, from_kind: kind, from_id: who.id, topic: t.type, subject: t.subject, about: t.ref, priority: t.priority, status: t.status, owner: t.owner === 'Unassigned' ? null : t.owner, at: at(t.at) });
      for (const m of t.thread) await add('ticket_messages', { ticket_id: t.id, by_kind: kind, by_name: m.by, text: m.text, at: at(m.at) });
    }
  });
}
if (process.argv[1]?.endsWith('seed.ts')) {
  if (production) throw new Error('Sample data is for development only');
  const password = process.env.SEED_PASSWORD ?? randomBytes(9).toString('base64url');
  await migrate(); await seed(password); await pool.end();
  console.log(`Sample data loaded.\nStaff sign-in: aditi@example.com (super admin), nitin@, sana@ or kiran@example.com\nPassword: ${password}`);
}
