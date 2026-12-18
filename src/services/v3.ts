import { fromBase64, toBase64, generateSaltBase64, generateMasterVaultKey } from './crypto';
import type {
  VaultItemInput,
  EncryptedVaultItem,
  VaultItem,
  Category,
  DecryptedBackupData,
  BackupEnvelope,
} from '../types/aman';
import { BACKUP_APP_ID, BACKUP_FORMAT, APP_SIGNATURE } from '../version';

const utf = new TextEncoder();
const fail = (): never => {
  throw new Error('تعذر التحقق من سلامة البيانات أو مفتاح الفتح');
};
const buf = (s: string) => new Uint8Array(fromBase64(s));
export const randomCode = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(32)), (v) => v.toString(16).padStart(2, '0')).join(
    '',
  );
export const hexDigest = async (s: string) =>
  Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', utf.encode(s))), (v) =>
    v.toString(16).padStart(2, '0'),
  ).join('');
async function argon(password: string, salt: string) {
  if (!password || password.length > 512 || buf(salt).length !== 16) fail();
  const config = { password, salt: buf(salt) };
  if (typeof window === 'undefined') {
    const { argon2id } = await import('hash-wasm');
    return argon2id({
      ...config,
      iterations: 3,
      memorySize: 32768,
      parallelism: 1,
      hashLength: 32,
      outputType: 'binary',
    });
  }
  const worker = new Worker(new URL('./argon.worker.ts', import.meta.url), { type: 'module' });
  try {
    return await new Promise<Uint8Array>((resolve, reject) => {
      const bad = () => reject(new Error('تعذر اشتقاق المفتاح محلياً'));
      const timer = setTimeout(bad, 45000);
      worker.onmessage = (e) => {
        clearTimeout(timer);
        if (e.data instanceof Uint8Array) resolve(e.data);
        else bad();
      };
      worker.onerror = () => {
        clearTimeout(timer);
        bad();
      };
      worker.postMessage(config);
    });
  } finally {
    worker.terminate();
  }
}
async function root(bytes: Uint8Array) {
  try {
    return await crypto.subtle.importKey('raw', new Uint8Array(bytes), 'HKDF', false, ['deriveKey']);
  } finally {
    bytes.fill(0);
  }
}
export async function runtimeKey(dek: CryptoKey) {
  return root(new Uint8Array(await crypto.subtle.exportKey('raw', dek)));
}
// Each GCM key has a single use. Its HKDF salt is fresh for every record revision.
async function subkey(base: CryptoKey, salt: Uint8Array, scope: string) {
  return crypto.subtle.deriveKey(
    { name: 'HKDF', salt: new Uint8Array(salt), info: utf.encode('AMAN/v3/' + scope), hash: 'SHA-256' },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}
export async function seal(base: CryptoKey, scope: string, value: unknown) {
  const salt = crypto.getRandomValues(new Uint8Array(32)),
    iv = crypto.getRandomValues(new Uint8Array(12));
  const clear = utf.encode(JSON.stringify(value));
  try {
    const data = await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv, additionalData: utf.encode(scope) },
      await subkey(base, salt, scope),
      clear,
    );
    const box = new Uint8Array(32 + data.byteLength);
    box.set(salt);
    box.set(new Uint8Array(data), 32);
    return 'ENC:' + toBase64(iv) + ':' + toBase64(box);
  } finally {
    clear.fill(0);
  }
}
export async function open<T>(base: CryptoKey, scope: string, encoded: string): Promise<T> {
  try {
    const parts = encoded.split(':');
    if (parts.length !== 3 || parts[0] !== 'ENC') fail();
    const data = buf(parts[2]),
      iv = buf(parts[1]);
    if (data.length < 49 || iv.length !== 12 || toBase64(data) !== parts[2] || toBase64(iv) !== parts[1])
      fail();
    const key = await subkey(base, data.slice(0, 32), scope);
    const clear = new Uint8Array(
      await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv, additionalData: utf.encode(scope) },
        key,
        data.slice(32),
      ),
    );
    try {
      return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(clear));
    } finally {
      clear.fill(0);
    }
  } catch {
    return fail();
  }
}
export interface KeyBox {
  v: 3;
  generation: string;
  salt: string;
  phrase: string;
  recovery: string;
  check: string;
}
export async function openBox(box: KeyBox, secret: string, method: 'phrase' | 'recovery' = 'phrase') {
  if (box.v !== 3 || !box.generation) fail();
  const base = await root(method === 'phrase' ? await argon(secret, box.salt) : utf.encode(secret));
  const raw = buf(await open<string>(base, box.generation + '/' + method, box[method]));
  try {
    if (raw.length !== 32) fail();
    const dek = await crypto.subtle.importKey('raw', raw, 'AES-GCM', true, ['encrypt', 'decrypt']);
    const key = await runtimeKey(dek);
    const proof = await open<string>(key, box.generation + '/check', box.check);
    if (!/^[a-f0-9]{64}$/.test(proof)) fail();
    return { key, dek, proof };
  } finally {
    raw.fill(0);
  }
}
export async function openWithSecret(box: KeyBox, secret: string) {
  if (/^[a-f0-9]{64}$/.test(secret)) {
    try {
      return await openBox(box, secret, 'recovery');
    } catch {
      // A passphrase may itself have 64 hex characters.
    }
  }
  return openBox(box, secret, 'phrase');
}
export function strong(s: string) {
  if (s.trim().length < 16 || s.length > 512 || new Set(s).size < 7)
    throw new Error('استخدم عبارة مستقلة من 16 محرفاً متنوعاً على الأقل');
}
export async function provision(
  phrase: string,
  recovery: string,
  service: string,
  dek?: CryptoKey,
  generation: string = crypto.randomUUID(),
) {
  strong(phrase);
  if (
    !/^[a-f0-9]{64}$/.test(service) ||
    !/^[a-f0-9]{64}$/.test(recovery) ||
    new Set([service, recovery, phrase]).size !== 3
  )
    fail();
  const master = dek || (await generateMasterVaultKey());
  const salt = generateSaltBase64(16),
    proof = randomCode(),
    key = await runtimeKey(master);
  const bytes = new Uint8Array(await crypto.subtle.exportKey('raw', master));
  try {
    const box: KeyBox = {
      v: 3,
      generation,
      salt,
      phrase: await seal(await root(await argon(phrase, salt)), generation + '/phrase', toBase64(bytes)),
      recovery: await seal(await root(utf.encode(recovery)), generation + '/recovery', toBase64(bytes)),
      check: await seal(key, generation + '/check', proof),
    };
    const primary = await openBox(box, phrase, 'phrase');
    const restored = await openBox(box, recovery, 'recovery');
    if (primary.proof !== proof || restored.proof !== proof) fail();
    return {
      key: primary.key,
      recoveryKey: restored.key,
      box,
      proofHash: await hexDigest(proof),
      serviceHash: await hexDigest(service),
    };
  } finally {
    bytes.fill(0);
  }
}
export async function packItem(key: CryptoKey, input: VaultItemInput, id: string = crypto.randomUUID()) {
  const { categoryId, ...fields } = input;
  return {
    id,
    categoryId,
    title: 'v3',
    urls: [],
    isFavorite: false,
    encryptedSecretsPayload: await seal(key, 'item/' + id, fields),
  };
}
export async function unpackItem(key: CryptoKey, row: EncryptedVaultItem): Promise<VaultItem> {
  if (row.title !== 'v3') fail();
  const fields = await open<VaultItemInput>(key, 'item/' + row.id, row.encryptedSecretsPayload);
  return {
    ...fields,
    categoryId: row.categoryId,
    id: row.id,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}
export async function unpackCategory(key: CryptoKey, c: Category) {
  return { ...c, name: await open<string>(key, 'category/' + c.id, c.name) };
}
export async function backupV3(data: DecryptedBackupData, password: string): Promise<BackupEnvelope> {
  strong(password);
  const salt = generateSaltBase64(),
    createdAt = new Date().toISOString();
  return {
    format: BACKUP_FORMAT,
    version: '3.0.0',
    app: BACKUP_APP_ID,
    designer: APP_SIGNATURE,
    salt,
    createdAt,
    payload: await seal(await root(await argon(password, salt)), 'backup/3/' + createdAt, data),
  };
}
export async function readBackupV3(b: BackupEnvelope, password: string) {
  if (b.app !== BACKUP_APP_ID || b.version !== '3.0.0' || b.format !== BACKUP_FORMAT) fail();
  return open<DecryptedBackupData>(
    await root(await argon(password, b.salt)),
    'backup/3/' + b.createdAt,
    b.payload,
  );
}
