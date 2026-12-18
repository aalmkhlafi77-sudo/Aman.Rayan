import { hashRaw } from '@node-rs/argon2';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { safeTimingCompare } from './crypto';

export const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const prefix = 'argon2id:32768:3:1:';
let active = 0;
export function pepper() {
  const value = process.env.AMAN_AUTH_PEPPER;
  if (
    !value ||
    !/^[a-f0-9]{64}$/i.test(value) ||
    value === process.env.SESSION_SECRET ||
    value === process.env.AMAN_BOOTSTRAP_TOKEN ||
    value === process.env.AMAN_MIGRATION_TOKEN
  )
    throw new Error('Independent 32-byte AMAN_AUTH_PEPPER required');
  return Buffer.from(value, 'hex');
}
export async function verifier(pin: string, salt: string) {
  if (!/^\d{6}$/.test(pin) || active >= 2) throw new Error('PIN verification unavailable');
  active++;
  try {
    const raw = await hashRaw(pin, {
      salt: Buffer.from(salt, 'base64'),
      memoryCost: 32768,
      timeCost: 3,
      parallelism: 1,
      algorithm: 2,
      outputLen: 32,
    });
    try {
      return (
        prefix +
        (process.env.AMAN_PEPPER_ID || '1') +
        ':' +
        createHmac('sha256', pepper()).update(raw).digest('hex')
      );
    } finally {
      raw.fill(0);
    }
  } finally {
    active--;
  }
}
export async function makeVerifier(pin: string) {
  const salt = randomBytes(16).toString('base64');
  return { salt, hash: await verifier(pin, salt) };
}
export async function checkPin(pin: unknown, salt: string, stored: string) {
  return (
    typeof pin === 'string' &&
    /^\d{6}$/.test(pin) &&
    stored.startsWith(prefix) &&
    safeTimingCompare(stored, await verifier(pin, salt))
  );
}
