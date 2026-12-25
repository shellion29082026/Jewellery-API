import type { FastifyInstance } from 'fastify';
import { config } from '../config.ts';
import { db, setting } from '../db.ts';
import { ApiError, bad, gone, pick, routes, T } from '../http.ts';
import { storage } from '../providers.ts';

/** Checks the bytes, not the name: a renamed file is refused. */
function sniff(b: Buffer) {
  if (b.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) return 'image/jpeg';
  if (b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (b.subarray(0, 4).toString() === 'RIFF' && b.subarray(8, 12).toString() === 'WEBP') return 'image/webp';
  if (b.subarray(0, 5).toString() === '%PDF-') return 'application/pdf';
}
const allowed = { customer: ['try_on_photo', 'return_photo'], vendor: ['vendor_document', 'product_photo', 'shop_photo'], staff: ['expense'] } as const;
const early = ['Draft', 'Changes requested', 'Active', 'Pending review'];

export default async function (app: FastifyInstance) {
  const r = routes(app, 'Files');
  app.addContentTypeParser(['image/jpeg', 'image/png', 'image/webp', 'application/pdf'], { parseAs: 'buffer', bodyLimit: config.maxUploadMb * 1024 * 1024 }, (_req, body, done) => done(null, body));

  r.post('/files', { as: ['customer', 'vendor', 'staff'], vendorStatus: early, summary: 'Upload a photo or PDF. Send the file itself as the request body, up to 8 MB, or 4 MB on Vercel.', limit: 40, query: T.Object({ purpose: pick('vendor_document', 'product_photo', 'shop_photo', 'try_on_photo', 'return_photo', 'expense') }) }, async ({ me, query, req }) => {
    const data = req.body;
    if (!Buffer.isBuffer(data) || !data.length) throw bad('Send a JPEG, PNG, WebP or PDF file', 'file_type');
    if (!(allowed[me!.kind] as readonly string[]).includes(query.purpose)) throw new ApiError(403, 'not_allowed', 'This account cannot upload that');
    const mime = sniff(data);
    if (!mime || (mime === 'application/pdf' && !['vendor_document', 'expense'].includes(query.purpose))) throw bad('Send a JPEG, PNG or WebP photo', 'file_type');
    if (query.purpose === 'try_on_photo' && !(await db.one('SELECT 1 FROM customers WHERE id = $1 AND photo_consent_at IS NOT NULL', [me!.id]))) throw new ApiError(403, 'consent_needed', 'Agree to photo use before adding one');
    const keep = query.purpose === 'try_on_photo' ? (await setting('tryOn')).keepDays : null;
    const f = (await db.one('INSERT INTO files (owner_kind, owner_id, purpose, mime, bytes, delete_after) VALUES ($1,$2,$3,$4,$5, now() + make_interval(days => $6)) RETURNING id, mime, bytes, delete_after', [me!.kind, me!.id, query.purpose, mime, data.length, keep]))!;
    try { await storage.save(f.id, data); } catch (e) { await db.q('DELETE FROM files WHERE id = $1', [f.id]); throw e; }
    return f;
  });

  r.get('/files/:id', { summary: 'Download a file you are allowed to see' }, async ({ me, params, reply }) => {
    if (!/^[0-9a-f-]{36}$/.test(params.id)) throw gone('File');
    const f = await db.one('SELECT * FROM files WHERE id = $1 AND (delete_after IS NULL OR delete_after > now())', [params.id]); if (!f) throw gone('File');
    const owner = me?.kind === f.ownerKind && me?.id === f.ownerId;
    const open = f.purpose === 'shop_photo' || (f.purpose === 'product_photo' && !!(await db.one("SELECT 1 FROM products WHERE $1 = ANY(photos) AND status = 'Active'", [f.id])));
    const staff = me?.kind === 'staff' && ((f.purpose === 'vendor_document' && me.areas.includes('Vendors')) || (f.purpose === 'product_photo' && me.areas.includes('Catalogue')) || (f.purpose === 'expense' && me.areas.includes('Finance')) || (f.purpose === 'return_photo' && me.areas.includes('Orders')));
    const shop = me?.kind === 'vendor' && f.purpose === 'return_photo' && !!(await db.one('SELECT 1 FROM returns r JOIN sub_orders s ON s.id = r.sub_order_id WHERE $1 = ANY(r.photos) AND s.vendor_id = $2', [f.id, me.id]));
    // Try-on photos are for the customer alone. No staff role opens them.
    if (!owner && !open && !staff && !shop) throw gone('File');
    return reply.type(f.mime).header('cache-control', open ? 'public, max-age=86400' : 'private, no-store').header('content-security-policy', "default-src 'none'").send(await storage.read(f.id));
  });
}
