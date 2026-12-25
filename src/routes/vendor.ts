import type { FastifyInstance } from 'fastify';
import { db, setting, tx, type Db, type Row } from '../db.ts';
import { bad, clash, found, Page, page, Paise, patchRow, pick, Reason, routes, T, Text, where, type Me } from '../http.ts';
import { acceptReturn, complete, currentRates, endOrder, giveCode, lockSub, mustBe, notify, readCode, shopSubs, step, subSelect, subView, toPiece, tryCode } from '../orders.ts';
import { pricePiece, type SubStatus } from '../rules.ts';

const docs = ['GST certificate', 'Owner PAN', 'BIS registration', 'Shop licence', 'Cancelled cheque'];
export const neededDocs = (sells: string[]) => docs.filter((d) => d !== 'BIS registration' || sells.some((s) => s !== 'Imitation'));
const gold = (m: string) => m === '22K gold' || m === '18K gold';
const Huid = T.String({ pattern: '^[A-Z0-9]{6}$' });
const applying = { as: 'vendor' as const, vendorStatus: ['Draft', 'Changes requested', 'Pending review', 'Active', 'Suspended', 'Rejected'] };
const seller = { as: 'vendor' as const };
/** A suspended shop still has to finish the orders it already has. */
const fulfil = { as: 'vendor' as const, vendorStatus: ['Active', 'Suspended'] };

const Diamond = T.Object({ carat: T.Number({ exclusiveMinimum: 0, maximum: 100 }), colour: Text(5), clarity: Text(6), cut: Text(20), lab: Text(20), origin: pick('Natural', 'Lab-grown') });
const Choice = T.Object({ label: Text(60), gem: T.String({ pattern: '^#[0-9a-fA-F]{6}$' }) });
const PieceBody = T.Object({
  name: Text(80), description: T.Optional(T.String({ maxLength: 2000 })), category: T.String(), subcategory: T.Optional(T.String()), kind: pick('ring', 'studs', 'jhumka', 'necklace', 'pendant', 'bangle', 'nosepin', 'tikka'),
  metal: pick('22K gold', '18K gold', '925 silver', 'Imitation'), weightMg: T.Optional(T.Integer({ minimum: 1, maximum: 5_000_000 })), grossWeightMg: T.Optional(T.Integer({ minimum: 1, maximum: 10_000_000 })), makingPct: T.Optional(T.Number({ minimum: 0, maximum: 40 })),
  stones: T.Optional(Paise()), fixedPrice: T.Optional(Paise(100)), diamond: T.Optional(Diamond), heightMm: T.Optional(T.Number({ minimum: 0 })), widthMm: T.Optional(T.Number({ minimum: 0 })), photos: T.Optional(T.Array(T.String({ format: 'uuid' }), { maxItems: 12 })), tryOn: T.Optional(T.Boolean()) });

async function checkPiece(c: Db, me: Me, b: typeof PieceBody.static) {
  const v = (await c.one('SELECT sells FROM vendors WHERE id = $1', [me.id]))!;
  const type = b.metal === 'Imitation' ? 'Imitation' : b.diamond ? 'Certified diamonds' : 'Gold and silver';
  if (!v.sells.includes(type)) throw bad(`Your shop is not set up to sell ${type.toLowerCase()}. Ask support to add it.`, 'type_not_allowed');
  if (b.metal === 'Imitation') {
    if (!b.fixedPrice) throw bad('Enter the price', 'price_needed');
    if (b.weightMg || b.makingPct || b.stones || b.diamond) throw bad('An imitation piece has only a fixed price', 'imitation_fields');
    if (/\b(gold|silver|diamond|22k|18k|hallmark)/i.test(b.name)) throw bad('An imitation piece cannot have gold, silver, diamond or hallmark in its name', 'imitation_name');
  } else {
    if (!b.weightMg) throw bad('Enter the net metal weight', 'weight_needed'); if (b.makingPct === undefined) throw bad('Enter the making charge', 'making_needed'); if (b.fixedPrice) throw bad('Gold and silver prices follow the metal rate', 'fixed_price');
    if (b.diamond && !gold(b.metal)) throw bad('Diamonds are sold only in hallmarked gold', 'diamond_metal'); if (b.diamond && !b.stones) throw bad('Enter the diamond value', 'diamond_value');
  }
  const k = await c.one('SELECT try_on FROM categories WHERE name = $1 AND active', [b.category]); if (!k) throw bad('Choose a category from the list', 'category');
  if (b.subcategory && !(await c.one('SELECT 1 FROM subcategories WHERE category = $1 AND name = $2 AND active', [b.category, b.subcategory]))) throw bad('Choose a style from the list', 'subcategory');
  const photos = b.photos ?? [];
  if (photos.length !== (await c.q("SELECT 1 FROM files WHERE id = ANY($1) AND owner_kind = 'vendor' AND owner_id = $2 AND purpose = 'product_photo'", [photos, me.id])).length) throw bad('Upload the photos again', 'photo_missing');
  return { ...b, tryOn: !!b.tryOn && k.tryOn };
}
const values = (b: Awaited<ReturnType<typeof checkPiece>>) => [b.name.trim(), b.description ?? '', b.category, b.subcategory ?? null, b.kind, b.metal, b.weightMg ?? 0, b.grossWeightMg ?? null, b.makingPct ?? 0, b.stones ?? 0, b.fixedPrice ?? 0, b.diamond ? JSON.stringify(b.diamond) : null, b.heightMm ?? null, b.widthMm ?? null, b.photos ?? [], b.tryOn];

export default async function (app: FastifyInstance) {
  const j = routes(app, 'Vendor application');
  const profile = async (id: string) => {
    const v = (await db.one('SELECT id, shop, owner, phone, address, area, pin, lat, lng, gstin, sells, status, note, about, hours, open_days, holidays, slots, slot_capacity, prep_hours, pickup, delivery, taking_orders, notify, payout_account IS NOT NULL AS payout_linked, joined_at FROM vendors WHERE id = $1', [id]))!;
    const have = await db.q('SELECT name, state, reason, file_id FROM vendor_documents WHERE vendor_id = $1', [id]);
    return { ...v, documents: neededDocs(v.sells).map((name) => have.find((d) => d.name === name) ?? { name, state: 'Missing', reason: null, fileId: null }) };
  };
  j.get('/vendor/me', { ...applying, summary: 'Your shop and where its application stands' }, ({ me }) => profile(me!.id));
  j.put('/vendor/application', { ...applying, vendorStatus: ['Draft', 'Changes requested'], summary: 'Fill in or fix the application', body: T.Object({ owner: Text(80), shop: Text(80), gstin: T.String({ pattern: '^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][A-Z0-9]Z[A-Z0-9]$' }), sells: T.Array(pick('Gold and silver', 'Certified diamonds', 'Imitation'), { minItems: 1, uniqueItems: true }), address: Text(200), area: Text(80), pin: T.String({ pattern: '^[1-9][0-9]{5}$' }), lat: T.Optional(T.Number({ minimum: -90, maximum: 90 })), lng: T.Optional(T.Number({ minimum: -180, maximum: 180 })) }) }, async ({ me, body }) => {
    const p = await setting('platform'); if (!body.pin.startsWith(p.pinPrefix)) throw bad(`We are open to ${p.city} shops for now`, 'outside_area');
    if (await db.one('SELECT 1 FROM vendors WHERE gstin = $1 AND id <> $2', [body.gstin, me!.id])) throw clash('That GST number is already registered', 'gstin_taken');
    await patchRow(db, 'vendors', 'id', me!.id, body, { owner: 'owner', shop: 'shop', gstin: 'gstin', sells: 'sells', address: 'address', area: 'area', pin: 'pin', lat: 'lat', lng: 'lng' }); return profile(me!.id);
  });
  j.put('/vendor/documents/:name', { ...applying, vendorStatus: ['Draft', 'Changes requested', 'Active'], summary: 'Attach an uploaded document', body: T.Object({ fileId: T.String({ format: 'uuid' }) }) }, async ({ me, params, body }) => {
    if (!docs.includes(params.name)) throw bad('That document is not on the list', 'document');
    found(await db.one("SELECT 1 FROM files WHERE id = $1 AND owner_kind = 'vendor' AND owner_id = $2 AND purpose = 'vendor_document'", [body.fileId, me!.id]), 'File');
    await db.q("INSERT INTO vendor_documents (vendor_id, name, file_id) VALUES ($1,$2,$3) ON CONFLICT (vendor_id, name) DO UPDATE SET file_id = $3, state = 'Waiting', reason = NULL", [me!.id, params.name, body.fileId]); return profile(me!.id);
  });
  j.post('/vendor/application/submit', { ...applying, vendorStatus: ['Draft', 'Changes requested'], summary: 'Send the application for review', body: T.Object({ acceptTerms: T.Literal(true), detailsTrue: T.Literal(true) }) }, async ({ me }) => {
    const v: Row = await profile(me!.id); if (!v.gstin) throw bad('Fill in your business details first', 'details_missing');
    const missing = v.documents.filter((d: Row) => d.state === 'Missing' || d.state === 'Rejected').map((d: Row) => d.name); if (missing.length) throw bad(`Add: ${missing.join(', ')}`, 'documents_missing');
    await db.q("UPDATE vendors SET status = 'Pending review', note = NULL WHERE id = $1", [me!.id]); return profile(me!.id);
  });

  const s = routes(app, 'Vendor shop');
  s.patch('/vendor/shop', { ...seller, summary: 'Hours, holidays, pickup, delivery and notifications', body: T.Object({ about: T.Optional(T.String({ maxLength: 1000 })), hours: T.Optional(Text(60)), openDays: T.Optional(T.Array(pick('Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'), { uniqueItems: true })), holidays: T.Optional(T.Array(T.String({ format: 'date' }), { maxItems: 60 })), slots: T.Optional(T.Array(Text(40), { maxItems: 12, uniqueItems: true })), slotCapacity: T.Optional(T.Integer({ minimum: 1, maximum: 100 })), prepHours: T.Optional(T.Integer({ minimum: 1, maximum: 72 })), pickup: T.Optional(T.Boolean()), delivery: T.Optional(T.Boolean()), takingOrders: T.Optional(T.Boolean()), notify: T.Optional(T.Object({ stock: T.Boolean(), payouts: T.Boolean(), approvals: T.Boolean() })) }) }, async ({ me, body }) => {
    await tx(async (c) => { const v = (await patchRow(c, 'vendors', 'id', me!.id, body, { about: 'about', hours: 'hours', openDays: 'open_days', holidays: 'holidays', slots: 'slots', slotCapacity: 'slot_capacity', prepHours: 'prep_hours', pickup: 'pickup', delivery: 'delivery', takingOrders: 'taking_orders', notify: 'notify' }))!; if (!v.pickup && !v.delivery) throw bad('Keep pickup or delivery on. To stop orders, turn off taking orders.', 'no_fulfilment'); });
    return profile(me!.id);
  });
  s.get('/vendor/dashboard', { ...fulfil, summary: 'Counts, new orders and money at a glance' }, async ({ me }) => {
    const by = await db.q('SELECT status, count(*) AS n FROM sub_orders WHERE vendor_id = $1 GROUP BY status', [me!.id]);
    const fresh = await db.q(`${subSelect} WHERE s.vendor_id = $1 AND s.status = 'awaiting' ORDER BY s.respond_by`, [me!.id]);
    return { counts: Object.fromEntries(by.map((b) => [b.status, b.n])), newOrders: await Promise.all(fresh.map((x) => subView(db, x, 'vendor'))), lowStock: (await db.one<{ n: number }>("SELECT count(*) AS n FROM variants v JOIN products p ON p.id = v.product_id WHERE p.vendor_id = $1 AND v.active AND p.status <> 'Archived' AND v.on_hand <= v.low_at", [me!.id]))!.n, rates: await currentRates(db) };
  });
  s.get('/vendor/sales', { ...fulfil, summary: 'Sales and best sellers', query: T.Object({ days: T.Optional(T.Integer({ minimum: 1, maximum: 365, default: 30 })) }) }, async ({ me, query }) => {
    const a = [me!.id, query.days ?? 30], since = "vendor_id = $1 AND placed_at > now() - make_interval(days => $2)";
    return { ...(await db.one(`SELECT coalesce(sum(goods) FILTER (WHERE status = 'completed'), 0)::bigint AS sales, count(*) FILTER (WHERE status = 'completed') AS completed, coalesce(sum(making) FILTER (WHERE status = 'completed'), 0)::bigint AS making, coalesce(sum(commission + commission_gst + CASE WHEN gateway_paid_by = 'vendor' THEN gateway_fee ELSE 0 END) FILTER (WHERE status = 'completed'), 0)::bigint AS fees,
      round(100.0 * count(*) FILTER (WHERE status NOT IN ('awaiting','rejected','expired')) / nullif(count(*) FILTER (WHERE status <> 'awaiting'), 0)) AS accepted_pct FROM sub_orders WHERE ${since}`, a))!,
      bestSellers: await db.q(`SELECT l.product_id, l.name, sum(l.qty)::int AS sold, sum(l.unit_total * l.qty)::bigint AS sales FROM order_lines l JOIN sub_orders s ON s.id = l.sub_order_id WHERE s.${since.replace('placed_at', 's.placed_at')} AND s.status = 'completed' GROUP BY 1, 2 ORDER BY 4 DESC LIMIT 10`, a) };
  });

  const p = routes(app, 'Vendor pieces');
  const addChoice = async (c: Db, id: string, k: typeof Choice.static) => {
    const label = k.label.trim(); if (await c.one('SELECT 1 FROM variants WHERE product_id = $1 AND lower(label) = lower($2)', [id, label])) throw clash('That choice already exists', 'duplicate');
    const n = (await c.one<{ n: number }>('SELECT count(*) AS n FROM variants WHERE product_id = $1', [id]))!.n + 1; await c.q('INSERT INTO variants (sku, product_id, label, gem) VALUES ($1,$2,$3,$4)', [`${id}-${label.replace(/[^A-Za-z0-9]/g, '').slice(0, 3).toUpperCase() || 'V'}${n}`, id, label, k.gem]);
  };
  const own = async (id: string, me: Me, c: Db = db) => found(await c.one('SELECT * FROM products WHERE id = $1 AND vendor_id = $2 FOR UPDATE', [id, me.id]), 'Piece');
  const view = async (id: string) => { const x = (await db.one('SELECT * FROM products WHERE id = $1', [id]))!, { rates } = await currentRates(db); return { ...x, price: pricePiece(toPiece(x), rates), variants: await db.q("SELECT v.sku, v.label, v.gem, v.on_hand, v.held, v.low_at, v.active, coalesce((SELECT jsonb_agg(jsonb_build_object('huid', huid, 'certificate', certificate, 'state', state) ORDER BY huid) FROM pieces WHERE sku = v.sku AND state IN ('In stock','Held')), '[]') AS pieces FROM variants v WHERE v.product_id = $1 ORDER BY v.sku", [id]) }; };
  p.get('/vendor/products', { ...seller, summary: 'Your pieces', query: T.Object({ status: T.Optional(T.String()), ...Page }) }, ({ me, query }) => page(`p.id, p.name, p.category, p.kind, p.type, p.metal, p.weight_mg, p.diamond, p.price, p.status, p.note, p.try_on, p.photos, p.description, p.subcategory, p.making_pct, p.stones, p.fixed_price, p.gross_weight_mg, p.height_mm, p.width_mm, (SELECT coalesce(jsonb_agg(jsonb_build_object('sku', v.sku, 'label', v.label, 'gem', v.gem, 'onHand', v.on_hand, 'held', v.held, 'pieces', (SELECT coalesce(jsonb_agg(jsonb_build_object('huid', i.huid, 'certificate', i.certificate, 'state', i.state) ORDER BY i.huid), '[]') FROM pieces i WHERE i.sku = v.sku AND i.state IN ('In stock','Held'))) ORDER BY v.sku), '[]') FROM variants v WHERE v.product_id = p.id) AS variants, (SELECT coalesce(sum(on_hand), 0)::int FROM variants v WHERE v.product_id = p.id) AS stock, (SELECT gem FROM variants v WHERE v.product_id = p.id ORDER BY sku LIMIT 1) AS gem`, 'priced_products p', where().add('p.vendor_id = ?', me!.id).add('p.status = ?', query.status), 'p.created_at DESC, p.id', query));
  p.get('/vendor/products/:id', { ...seller, summary: 'One piece with stock and hallmark IDs' }, async ({ me, params }) => { found(await db.one('SELECT 1 FROM products WHERE id = $1 AND vendor_id = $2', [params.id, me!.id]), 'Piece'); return view(params.id); });
  p.post('/vendor/products/price', { ...seller, summary: 'What customers would pay, before you save', body: PieceBody }, async ({ body }) => { const { rates } = await currentRates(db); return pricePiece({ metal: body.metal, weightMg: body.weightMg ?? 0, makingPct: body.makingPct ?? 0, stones: body.stones ?? 0, fixedPrice: body.fixedPrice }, rates); });
  p.post('/vendor/products', { ...seller, summary: 'Add a piece, with its stones or sizes. Staff check it before customers see it.', body: T.Object({ ...PieceBody.properties, choices: T.Optional(T.Array(Choice, { maxItems: 20 })) }) }, async ({ me, body }) => {
    const id = await tx(async (c) => {
      const b = await checkPiece(c, me!, body); await c.q('INSERT INTO brands (name) SELECT shop FROM vendors WHERE id = $1 ON CONFLICT DO NOTHING', [me!.id]);
      const x = (await c.one('INSERT INTO products (name, description, category, subcategory, kind, metal, weight_mg, gross_weight_mg, making_pct, stones, fixed_price, diamond, height_mm, width_mm, photos, try_on, vendor_id, brand) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,(SELECT shop FROM vendors WHERE id = $17)) RETURNING id', [...values(b), me!.id]))!;
      const twin = await c.one("SELECT name FROM products WHERE lower(name) = lower($1) AND id <> $2 AND status <> 'Archived' LIMIT 1", [b.name.trim(), x.id]); if (twin) await c.q('UPDATE products SET flag = $2 WHERE id = $1', [x.id, `Same name as another piece: ${twin.name}`]);
      for (const k of body.choices ?? []) await addChoice(c, x.id, k);
      return x.id as string;
    }); return view(id);
  });
  p.put('/vendor/products/:id', { ...seller, summary: 'Change a piece. Anything but the making charge is checked again.', body: PieceBody }, async ({ me, params, body }) => {
    await tx(async (c) => {
      const x = await own(params.id, me!, c), b = await checkPiece(c, me!, body);
      if (x.status === 'Rejected' || x.status === 'Archived') throw clash(`This piece is ${x.status.toLowerCase()}`, 'wrong_status');
      const had = JSON.stringify(x.diamond && Object.entries(x.diamond).sort()), now = JSON.stringify(b.diamond ? Object.entries(b.diamond).sort() : null);
      if ((x.metal !== b.metal || !!x.diamond !== !!b.diamond) && (await c.one<{ n: number }>('SELECT coalesce(sum(on_hand), 0)::int AS n FROM variants WHERE product_id = $1', [x.id]))!.n) throw clash('Metal and diamond cannot change while pieces are in stock', 'in_stock');
      const recheck = x.name !== b.name.trim() || x.metal !== b.metal || x.weightMg !== (b.weightMg ?? 0) || x.stones !== (b.stones ?? 0) || x.fixedPrice !== (b.fixedPrice ?? 0) || x.category !== b.category || x.description !== (b.description ?? '') || had !== now || JSON.stringify(x.photos) !== JSON.stringify(b.photos ?? []);
      await c.q(`UPDATE products SET name=$1, description=$2, category=$3, subcategory=$4, kind=$5, metal=$6, weight_mg=$7, gross_weight_mg=$8, making_pct=$9, stones=$10, fixed_price=$11, diamond=$12, height_mm=$13, width_mm=$14, photos=$15, try_on=$16${recheck ? ", status = 'Pending approval', note = NULL" : ''} WHERE id = $17`, [...values(b), x.id]);
    }); return view(params.id);
  });
  p.post('/vendor/products/:id/status', { ...seller, summary: 'Hide, show or archive a piece', body: T.Object({ status: pick('Active', 'Paused', 'Archived') }) }, async ({ me, params, body }) => {
    await tx(async (c) => { const x = await own(params.id, me!, c); if (!(body.status === 'Archived' ? x.status !== 'Archived' : ['Active', 'Paused'].includes(x.status))) throw clash(`This piece is ${x.status.toLowerCase()}`, 'wrong_status'); await c.q('UPDATE products SET status = $2 WHERE id = $1', [x.id, body.status]); }); return view(params.id);
  });
  p.post('/vendor/products/:id/variants', { ...seller, summary: 'Add a stone or size', body: Choice }, async ({ me, params, body }) => {
    await tx(async (c) => {
      const x = await own(params.id, me!, c); await addChoice(c, x.id, body);
    }); return view(params.id);
  });

  const k = routes(app, 'Vendor stock');
  const lockSku = async (c: Db, sku: string, me: Me) => found(await c.one('SELECT v.*, p.metal, p.diamond, p.name FROM variants v JOIN products p ON p.id = v.product_id WHERE v.sku = $1 AND p.vendor_id = $2 FOR UPDATE OF v', [sku, me.id]), 'Piece');
  k.get('/vendor/stock', { ...seller, summary: 'Stock, lowest first', query: T.Object({ low: T.Optional(T.Boolean()), ...Page }) }, ({ me, query }) => { const w = where().add('p.vendor_id = ?', me!.id).raw("p.status <> 'Archived'"); if (query.low) w.raw('v.on_hand <= v.low_at'); return page('v.sku, v.label, v.gem, v.on_hand, v.held, v.low_at, p.id AS product_id, p.name, p.kind, p.metal, p.price', 'variants v JOIN priced_products p ON p.id = v.product_id', w, 'v.on_hand, v.sku', query); });
  k.get('/vendor/stock/moves', { ...seller, summary: 'Stock changes', query: T.Object({ sku: T.Optional(T.String()), ...Page }) }, ({ me, query }) => page('m.*, p.name, v.label', 'stock_moves m JOIN variants v USING (sku) JOIN products p ON p.id = v.product_id', where().add('p.vendor_id = ?', me!.id).add('m.sku = ?', query.sku), 'm.id DESC', query));
  k.post('/vendor/stock/:sku/add', { ...seller, summary: 'Add stock. Gold needs one hallmark ID a piece, and diamonds a certificate too.', body: T.Object({ pieces: T.Optional(T.Array(T.Object({ huid: Huid, certificate: T.Optional(Text(40)) }), { minItems: 1, maxItems: 100 })), count: T.Optional(T.Integer({ minimum: 1, maximum: 1000 })) }) }, ({ me, params, body }) => tx(async (c) => {
    const v = await lockSku(c, params.sku, me!), n = gold(v.metal) ? body.pieces?.length : body.count;
    if (!n) throw bad(gold(v.metal) ? 'Enter the hallmark ID of each gold piece' : 'Enter how many pieces', 'pieces_needed'); if (gold(v.metal) ? body.count : body.pieces) throw bad('Send hallmark IDs for gold, or a count for anything else', 'pieces_needed');
    for (const x of body.pieces ?? []) {
      if (!!v.diamond !== !!x.certificate) throw bad(v.diamond ? `Enter the diamond certificate for ${x.huid}` : 'This piece has no certified diamond', 'certificate');
      if (!(await c.one('INSERT INTO pieces (huid, sku, certificate) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING RETURNING huid', [x.huid, v.sku, x.certificate ?? null]))) throw clash(`${x.huid} or its certificate is already registered`, 'duplicate_piece');
    }
    await c.q('UPDATE variants SET on_hand = on_hand + $2 WHERE sku = $1', [v.sku, n]); await c.q("INSERT INTO stock_moves (sku, change, kind, reason, huid, by_whom) VALUES ($1,$2,'Addition','New stock received',$3,$4)", [v.sku, n, body.pieces?.map((x) => x.huid).join(', ') ?? null, me!.name]); return { sku: v.sku, onHand: v.onHand + n };
  }));
  k.post('/vendor/stock/:sku/remove', { ...seller, summary: 'Remove stock, with a reason', body: T.Object({ huid: T.Optional(Huid), count: T.Optional(T.Integer({ minimum: 1, maximum: 1000 })), reason: pick('Sold in the shop', 'Damaged', 'Sent for repair', 'Count was wrong') }) }, ({ me, params, body }) => tx(async (c) => {
    const v = await lockSku(c, params.sku, me!), n = gold(v.metal) ? 1 : body.count ?? 1; if (gold(v.metal) && !body.huid) throw bad('Choose which hallmark ID to remove', 'huid_needed');
    if (v.onHand - v.held < n) throw clash(v.held ? 'A customer is paying for this piece right now. Try again in 10 minutes.' : 'There are not that many in stock', 'held');
    if (body.huid && !(await c.one(`UPDATE pieces SET state = 'Removed' WHERE huid = $1 AND sku = $2 AND state = 'In stock' RETURNING huid`, [body.huid, v.sku]))) throw clash('That piece is held by a customer or not in stock', 'held');
    const left = v.onHand - n, wrong = body.reason === 'Count was wrong'; await c.q('UPDATE variants SET on_hand = $2 WHERE sku = $1', [v.sku, left]);
    await c.q('INSERT INTO stock_moves (sku, change, kind, reason, huid, by_whom, review) VALUES ($1,$2,$3,$4,$5,$6,$7)', [v.sku, -n, body.reason === 'Damaged' ? 'Damaged' : 'Correction', body.reason, body.huid ?? null, me!.name, wrong && n >= 2 ? 'Needs review' : 'OK']);
    if (left <= v.lowAt) await notify(c, 'vendor', me!.id, 'Low stock', { name: v.name, label: v.label, left }); return { sku: v.sku, onHand: left };
  }));

  const o = routes(app, 'Vendor orders');
  const show = async (id: string, me: Me) => subView(db, found(await db.one(`${subSelect} WHERE s.id = $1 AND s.vendor_id = $2`, [id, me.id]), 'Order'), 'vendor');
  o.get('/vendor/orders', { ...fulfil, summary: 'Your orders. full=true adds pieces, money and history.', query: T.Object({ full: T.Optional(T.Boolean()), status: T.Optional(T.String({ description: 'One or more, separated by commas' })), ...Page }) }, async ({ me, query }) => { const r = await page("s.id, s.status, s.mode, s.slot, s.slot_date, s.placed_at, s.respond_by, s.vendor_net, s.payout, split_part(c.name, ' ', 1) AS customer, (SELECT jsonb_agg(jsonb_build_object('name', l.name, 'label', l.label, 'kind', l.kind, 'metal', l.metal, 'gem', l.gem, 'weightMg', l.weight_mg, 'qty', l.qty)) FROM order_lines l WHERE l.sub_order_id = s.id) AS items", 'sub_orders s JOIN orders o ON o.id = s.order_id JOIN customers c ON c.id = o.customer_id', where().add('s.vendor_id = ?', me!.id).add('s.status::text = ANY(?)', query.status?.split(',')), 's.placed_at DESC, s.id', query); return query.full ? { ...r, items: await shopSubs(db, r.items.map((x) => x.id)) } : r; });
  o.get('/vendor/orders/:id', { ...fulfil, summary: 'One order and what you will receive' }, ({ me, params }) => show(params.id, me!));
  const move = (path: string, summary: string, from: SubStatus[], work: (c: Db, s: Row, me: Me) => Promise<unknown>) => o.post(`/vendor/orders/:id/${path}`, { ...fulfil, summary }, async ({ me, params }) => { await tx(async (c) => { const s = await lockSub(c, params.id, { vendorId: me!.id }); mustBe(s, ...from); await work(c, s, me!); }); return show(params.id, me!); });
  move('accept', 'Accept within 15 minutes', ['awaiting'], async (c, s, me) => { if (s.respondBy < new Date()) throw clash('The 15 minutes are over, so this order is being refunded', 'too_late'); await step(c, s, 'accepted', 'Vendor accepted', me.name); await notify(c, 'customer', s.customerId, 'Order accepted', { shop: s.shop, order: s.id }, s.id); });
  move('prepare', 'Start preparing', ['accepted'], (c, s, me) => step(c, s, 'preparing', 'Final polish, weighing and hallmark check', me.name));
  o.post('/vendor/orders/:id/reject', { ...fulfil, summary: 'Reject, with a full refund to the customer', body: T.Object({ reason: pick('Sold in the shop', 'Damaged or needs repair', 'Shop closed today') }) }, async ({ me, params, body }) => {
    // A piece that was sold or damaged must not go back on sale.
    await tx(async (c) => { const s = await lockSub(c, params.id, { vendorId: me!.id }); mustBe(s, 'awaiting', 'accepted', 'preparing'); await endOrder(c, s, 'rejected', body.reason, s.shop, body.reason === 'Shop closed today'); }); return show(params.id, me!);
  });
  const Checks = T.Array(T.Object({ lineId: T.Integer(), weightsMg: T.Optional(T.Array(T.Integer({ minimum: 1 }))), huids: T.Optional(T.Array(Huid)), certificates: T.Optional(T.Array(T.String())) }), { minItems: 1 });
  /** Weight within 10 mg, and every hallmark ID and certificate exactly as billed. */
  async function verify(c: Db, id: string, checks: typeof Checks.static) {
    const set = (a: string[] = []) => [...a].sort().join();
    for (const l of await c.q('SELECT * FROM order_lines WHERE sub_order_id = $1', [id])) {
      const k = checks.find((x) => x.lineId === l.id); if (!k) throw bad(`Check ${l.name} first`, 'check_missing');
      if (l.metal !== 'Imitation' && (k.weightsMg?.length !== l.qty || k.weightsMg!.some((w) => Math.abs(w - l.weightMg) > 10))) throw bad(`The bill says ${(l.weightMg / 1000).toFixed(3)} g for ${l.name}. Check the piece on your scale.`, 'weight_mismatch');
      if (set(k.huids) !== set(l.huids)) throw bad(`The hallmark ID on ${l.name} does not match the bill`, 'huid_mismatch');
      if (set(k.certificates) !== set(l.certificates)) throw bad(`The diamond certificate for ${l.name} does not match the bill`, 'certificate_mismatch');
    }
  }
  o.post('/vendor/orders/:id/ready', { ...fulfil, summary: 'Weigh, match the hallmark ID and certificate, and mark as ready', body: T.Object({ checks: Checks, packed: T.Literal(true) }) }, async ({ me, params, body }) => {
    await tx(async (c) => { const s = await lockSub(c, params.id, { vendorId: me!.id }); mustBe(s, 'preparing'); await verify(c, s.id, body.checks); const pick_ = s.mode === 'Pickup'; await step(c, s, pick_ ? 'ready_pickup' : 'ready_dispatch', pick_ ? 'Ready for pickup. Code sent to customer.' : 'Sealed and ready for the courier', me!.name); await c.q('UPDATE sub_orders SET ready_at = now() WHERE id = $1', [s.id]); if (pick_) await giveCode(c, s); }); return show(params.id, me!);
  });
  o.post('/vendor/orders/:id/dispatch', { ...fulfil, summary: 'Hand the sealed box to the courier', body: T.Object({ reference: Text(80) }) }, async ({ me, params, body }) => {
    await tx(async (c) => { const s = await lockSub(c, params.id, { vendorId: me!.id }); mustBe(s, 'ready_dispatch'); await step(c, s, 'dispatched', 'Handed to insured courier in a sealed box', me!.name); await c.q('UPDATE sub_orders SET courier_ref = $2 WHERE id = $1', [s.id, body.reference]); await giveCode(c, s); }); return show(params.id, me!);
  });
  o.post('/vendor/orders/:id/handover', { ...fulfil, summary: 'Finish a pickup or delivery with the customer\'s code', limit: 20, body: T.Object({ code: T.String({ pattern: '^[0-9]{6}$' }), idChecked: T.Literal(true) }) }, async ({ me, params, body }) => {
    const problem = await tx(async (c) => { const s = await lockSub(c, params.id, { vendorId: me!.id }); mustBe(s, 'ready_pickup', 'dispatched'); const wrong = readCode(s) === null ? 'No code has been issued' : await tryCode(c, s, body.code); if (!wrong) await complete(c, s, s.mode === 'Pickup' ? 'Collected. Code verified, hallmark shown.' : 'Delivered. Code verified, seal intact.', me!.name); return wrong; });
    if (problem) throw bad(problem, 'wrong_code'); return show(params.id, me!);
  });
  o.post('/vendor/orders/:id/delivery-failed', { ...fulfil, summary: 'The courier brought the box back', body: Reason }, async ({ me, params, body }) => { await tx(async (c) => { const s = await lockSub(c, params.id, { vendorId: me!.id }); mustBe(s, 'dispatched'); await endOrder(c, s, 'delivery_failed', body.reason, s.shop, true); }); return show(params.id, me!); });
  o.post('/vendor/orders/:id/return/accept', { ...fulfil, summary: 'The returned piece matches the bill. Refunds the customer.', body: T.Object({ checks: Checks, tagAttached: T.Literal(true), billPresent: T.Literal(true) }) }, async ({ me, params, body }) => { await tx(async (c) => { const s = await lockSub(c, params.id, { vendorId: me!.id }); mustBe(s, 'return_requested'); await verify(c, s.id, body.checks); await acceptReturn(c, s, me!.name); }); return show(params.id, me!); });
  o.post('/vendor/orders/:id/return/dispute', { ...fulfil, summary: 'Something does not match. Support decides.', body: Reason }, async ({ me, params, body }) => { await tx(async (c) => { const s = await lockSub(c, params.id, { vendorId: me!.id }); mustBe(s, 'return_requested'); await c.q("UPDATE returns SET status = 'Disputed', note = $2 WHERE sub_order_id = $1", [s.id, body.reason]); await step(c, s, 'return_requested', `Shop disputed the return: ${body.reason}`, me!.name); }); return show(params.id, me!); });

  const m = routes(app, 'Vendor money');
  m.get('/vendor/money', { ...fulfil, summary: 'What is ready, waiting and paid' }, async ({ me }) => (await db.one(`SELECT coalesce(sum(vendor_net) FILTER (WHERE payout = 'Payable'), 0)::bigint AS payable, coalesce(sum(vendor_net) FILTER (WHERE payout = 'On hold'), 0)::bigint AS on_hold, coalesce(sum(vendor_net) FILTER (WHERE payout = 'Paid'), 0)::bigint AS paid,
    coalesce(sum(commission + commission_gst + CASE WHEN gateway_paid_by = 'vendor' THEN gateway_fee ELSE 0 END) FILTER (WHERE making > 0), 0)::bigint AS fees, coalesce(sum(making), 0)::bigint AS making FROM sub_orders WHERE vendor_id = $1 AND status = 'completed'`, [me!.id]))!);
  m.get('/vendor/earnings', { ...fulfil, summary: 'Earnings order by order', query: T.Object({ payout: T.Optional(pick('On hold', 'Payable', 'Paid')), ...Page }) }, ({ me, query }) => page('id, placed_at, completed_at, goods, delivery, commission_pct, commission, commission_gst, gateway_fee, tds, tcs, vendor_net, payout, batch_id', 'sub_orders', where().add('vendor_id = ?', me!.id).raw("status = 'completed'").add('payout = ?', query.payout), 'completed_at DESC', query));
  m.get('/vendor/payouts', { ...fulfil, summary: 'Past payouts' }, ({ me }) => db.q("SELECT b.id, b.bank_ref, b.paid_at, count(*) AS orders, sum(s.vendor_net)::bigint AS amount FROM payout_batches b JOIN sub_orders s ON s.batch_id = b.id WHERE s.vendor_id = $1 AND b.status = 'Paid' GROUP BY b.id ORDER BY b.paid_at DESC", [me!.id]));
}
