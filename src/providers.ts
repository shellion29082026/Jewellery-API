/** Outside services. Each has a stand-in for development; put the real one behind the same interface. */
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { config } from './config.ts';
import { db } from './db.ts';

export interface PaymentGateway {
  name: string;
  createOrder(p: { reference: string; amount: number }): Promise<{ id: string }>;
  /** Must be safe to call twice with the same key. */
  refund(p: { paymentId: string; amount: number; key: string }): Promise<{ id: string }>;
}
export const payments: PaymentGateway = {
  name: 'sandbox',
  createOrder: async () => ({ id: `order_${randomUUID()}` }),
  refund: async ({ key }) => ({ id: `rfnd_${key}` }),
};

export interface Messenger { code(contact: string, code: string): Promise<void>; invite(email: string, link: string): Promise<void>; notify(to: { kind: string; id: string }, title: string, body: string): Promise<void> }
/** Kept in memory so developers and tests can read what would have been sent. */
export const outbox: { to: string; text: string }[] = [];
const keep = (to: string, text: string) => { outbox.push({ to, text }); if (outbox.length > 200) outbox.shift(); };
export const messenger: Messenger = {
  code: async (contact, code) => keep(contact, code),
  invite: async (email, link) => keep(email, link),
  notify: async (to, title, body) => keep(`${to.kind}:${to.id}`, `${title}: ${body}`),
};

export interface TryOnProvider { run(p: { photo: Buffer; productPhoto: Buffer | null; category: string }): Promise<{ image: Buffer | null; mime: string; ref: string }> }
/** Returns no picture, so the app keeps using its drawn portrait. */
export const tryOn: TryOnProvider = { run: async () => ({ image: null, mime: 'image/jpeg', ref: `sandbox_${randomUUID()}` }) };

/** Local disk, or the database where the disk is not kept. Move to object storage as photos grow. */
const path = (id: string) => join(config.filesDir, id.slice(0, 2), id);
const disk = {
  save: async (id: string, data: Buffer) => { await mkdir(join(config.filesDir, id.slice(0, 2)), { recursive: true }); await writeFile(path(id), data); },
  read: (id: string) => readFile(path(id)),
  remove: (id: string) => rm(path(id), { force: true }),
};
const table: typeof disk = {
  save: async (id, data) => { await db.q('INSERT INTO file_data (id, data) VALUES ($1, $2)', [id, data]); },
  read: async (id) => { const f = await db.one<{ data: Buffer }>('SELECT data FROM file_data WHERE id = $1', [id]); if (!f) throw new Error(`File ${id} has no content`); return f.data as Buffer<ArrayBuffer>; },
  remove: async (id) => { await db.q('DELETE FROM file_data WHERE id = $1', [id]); },
};
export const storage = config.filesInDatabase ? table : disk;
