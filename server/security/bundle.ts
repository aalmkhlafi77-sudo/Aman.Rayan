import { safeTimingCompare } from './crypto';
import { digest } from './verifier';
import type { KeyBox } from '../../src/services/v3';
export type Bundle = { box: KeyBox; proofHash: string; serviceHash: string };
export const code = (v: unknown): v is string => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);
export function matches(v: unknown, h: string) {
  return code(v) && safeTimingCompare(digest(v), h);
}
export function parseBundle(raw: unknown): Bundle {
  const b = typeof raw === 'string' ? JSON.parse(raw) : (raw as Bundle);
  if (
    !b ||
    !code(b.serviceHash) ||
    !code(b.proofHash) ||
    b.proofHash === b.serviceHash ||
    Object.keys(b).sort().join() !== 'box,proofHash,serviceHash'
  )
    throw Error('Invalid keys');
  const k = b.box;
  if (
    !k ||
    k.v !== 3 ||
    Object.keys(k).sort().join() !== 'check,generation,phrase,recovery,salt,v' ||
    !/^[a-f0-9-]{36}$/.test(k.generation) ||
    !/^[A-Za-z0-9+/]{22}==$/.test(k.salt)
  )
    throw Error('Invalid generation');
  for (const value of [k.phrase, k.recovery, k.check]) {
    if (typeof value !== 'string' || !/^ENC:[A-Za-z0-9+/]{16}:[A-Za-z0-9+/=]{120,164}$/.test(value))
      throw Error('Invalid envelope');
  }
  return b;
}
