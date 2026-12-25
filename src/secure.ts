import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, randomInt, scrypt as scryptCb, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { config } from './config.ts';
const scrypt = promisify(scryptCb) as (p: string, s: Buffer, n: number) => Promise<Buffer>;

export const newToken = () => randomBytes(32).toString('base64url');
export const hash = (v: string) => createHash('sha256').update(v).digest('hex');
/** Six-digit codes are guessable from a plain hash, so they are keyed. */
export const codeHash = (contact: string, code: string) => createHmac('sha256', config.dataKey).update(`${contact}:${code}`).digest('hex');
export const sixDigits = () => String(randomInt(100_000, 1_000_000));
export const same = (a: string, b: string) => { const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && timingSafeEqual(x, y); };
export const sign = (body: string | Buffer) => createHmac('sha256', config.webhookSecret).update(body).digest('hex');

export async function hashPassword(p: string) { const salt = randomBytes(16); return `${salt.toString('hex')}:${(await scrypt(p, salt, 64)).toString('hex')}`; }
export async function checkPassword(p: string, stored: string | null) {
  // Always do the slow work, so timing does not reveal which emails exist.
  const [salt, want] = (stored ?? `${'00'.repeat(16)}:${'00'.repeat(64)}`).split(':');
  const got = await scrypt(p, Buffer.from(salt, 'hex'), 64);
  return timingSafeEqual(got, Buffer.from(want, 'hex')) && stored !== null;
}
export function encrypt(text: string) {
  const iv = randomBytes(12), c = createCipheriv('aes-256-gcm', config.dataKey, iv);
  return Buffer.concat([iv, c.update(text, 'utf8'), c.final(), c.getAuthTag()]).toString('base64');
}
export function decrypt(box: string) {
  const b = Buffer.from(box, 'base64'), d = createDecipheriv('aes-256-gcm', config.dataKey, b.subarray(0, 12));
  d.setAuthTag(b.subarray(-16));
  return Buffer.concat([d.update(b.subarray(12, -16)), d.final()]).toString('utf8');
}
