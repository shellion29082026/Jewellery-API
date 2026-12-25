import { waitUntil } from '@vercel/functions';
import { serverless } from './config.ts';

/** Work that goes on after the reply is sent. Vercel would otherwise freeze it. The promise must not reject. */
export const afterReply = (work: Promise<unknown>) => { if (serverless) waitUntil(work); };
