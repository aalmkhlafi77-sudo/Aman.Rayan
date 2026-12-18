import { unwrapMasterKeyWithPin, fromBase64 } from './crypto';
import { backupV3, readBackupV3, hexDigest, packItem, unpackItem, seal, open } from './v3';
import { ask, newBundle } from './dialog';
import type { VaultItem, Category } from '../types/aman';

type OldRow = {
  id: string;
  title: string;
  username: string | null;
  email: string | null;
  urls_json: string | null;
  encrypted_password: string | null;
  encrypted_notes: string | null;
  encrypted_payload: string | null;
  category_id: string | null;
  is_favorite: number;
  created_at: string;
  updated_at: string;
};
type Snapshot = {
  items: OldRow[];
  categories: { id: string; name: string; created_at: string }[];
  settings: { auto_lock_minutes: number; clipboard_clear_seconds: number }[];
  audit: unknown[];
};
type Post = <T>(step: string, body: unknown) => Promise<T>;
function equal(a: unknown, b: unknown) {
  const canonical = (o: unknown) =>
    JSON.stringify(o, (_, v) =>
      v && typeof v === 'object' && !Array.isArray(v)
        ? Object.fromEntries(
            Object.keys(v)
              .sort()
              .map((k) => [k, v[k]]),
          )
        : v,
    );
  if (canonical(a) !== canonical(b)) throw Error('توقّف الترحيل بسبب اختلاف البيانات');
}
export async function decodeOld(key: CryptoKey, data: Snapshot) {
  async function decrypt(s: string | null) {
    if (s == null || s === '') return s;
    const [tag, iv, body, ...extra] = s.split(':');
    if (tag !== 'ENC' || extra.length || !iv || !body) throw Error('Invalid field');
    return new TextDecoder('utf-8', { fatal: true }).decode(
      await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: new Uint8Array(fromBase64(iv)) },
        key,
        new Uint8Array(fromBase64(body)),
      ),
    );
  }
  const expectedFields = [
    'id', 'title', 'username', 'email', 'encrypted_password', 'encrypted_notes', 'urls_json',
    'category_id', 'is_favorite', 'encrypted_payload', 'created_at', 'updated_at',
  ].sort();
  for (const c of data.categories) equal(Object.keys(c).sort(), ['created_at', 'id', 'name']);
  const categories: Category[] = data.categories.map((c) => ({
    id: c.id,
    name: c.name,
    createdAt: c.created_at,
  }));
  const items: VaultItem[] = [];
  for (const row of data.items) {
    equal(Object.keys(row).sort(), expectedFields);
    const raw = await decrypt(row.encrypted_payload);
    const secrets =
      raw == null
        ? { apiKeys: [], tokens: [], secretKeys: [], licenseKeys: [], certificates: [] }
        : JSON.parse(raw);
    const names = ['apiKeys', 'tokens', 'secretKeys', 'licenseKeys', 'certificates'];
    equal(Object.keys(secrets).sort(), names.sort());
    const urls = JSON.parse(row.urls_json ?? '[]');
    if (
      !names.every((n) => Array.isArray(secrets[n])) ||
      !Array.isArray(urls) ||
      ![0, 1].includes(row.is_favorite) ||
      (row.category_id != null && !categories.some((c) => c.id === row.category_id))
    )
      throw Error('بيانات غير متوافقة');
    items.push({
      ...secrets,
      // Keep null legacy containers distinct from explicitly saved empty arrays.
      ...(row.urls_json == null || raw == null
        ? { legacyNulls: { urls: row.urls_json == null, secrets: raw == null } }
        : {}),
      id: row.id,
      title: row.title,
      username: row.username,
      email: row.email,
      urls,
      notes: await decrypt(row.encrypted_notes),
      password: await decrypt(row.encrypted_password),
      categoryId: row.category_id ?? undefined,
      isFavorite: Boolean(row.is_favorite),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    });
  }
  return { items, categories };
}
export async function migrateClient(pin: string, post: Post) {
  const [token] = await ask(
    'ترقية التشفير القديمة',
    ['تفويض الترحيل المستقل'],
    'تتطلب الترقية تفويضاً مستقلاً ونسخة مشفرة، وستحتاج إلى إعادة تسجيل المصادق. لا تغلق الصفحة حتى اكتمال التحقق.',
  );
  const start = await post<{
    wrapped: string;
    salt: string;
    operation: string;
    ticket: string;
    data: Snapshot;
  }>('begin', { pin, token });
  const { operation, ticket, data } = start;
  const old = await unwrapMasterKeyWithPin(start.wrapped, pin, start.salt);
  const { items, categories } = await decodeOld(old, data);
  const [password] = await ask(
    'نسخة ما قبل الترحيل',
    ['عبارة النسخة المستقلة'],
    '16 محرفاً متنوعاً على الأقل',
  );
  const snapshot = {
    items,
    categories,
    exportedAt: new Date().toISOString(),
    audit: data.audit,
    originalSettings: data.settings,
    settings: data.settings[0]
      ? {
          autoLockMinutes: data.settings[0].auto_lock_minutes,
          clipboardClearSeconds: data.settings[0].clipboard_clear_seconds,
        }
      : undefined,
  };
  const backup = await backupV3(snapshot, password);
  const link = document.createElement('a');
  link.href = URL.createObjectURL(new Blob([JSON.stringify(backup)], { type: 'application/json' }));
  link.download = 'aman-before-' + operation + '.aman';
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 30000);
  const [repeat] = await ask(
    'اختبار النسخة المنزّلة',
    ['أعد إدخال عبارة النسخة'],
    'احتفظ بالنسخة مستقلة، ثم اختر الملف المنزّل للتحقق منه.',
  );
  const file = await new Promise<File>((resolve, reject) => {
    const picker = document.createElement('input');
    picker.type = 'file';
    picker.accept = '.aman';
    picker.onchange = () =>
      picker.files?.[0] ? resolve(picker.files[0]) : reject(Error('لا يوجد ملف'));
    picker.oncancel = () => reject(Error('تم الإلغاء'));
    picker.click();
  });
  if (file.size > 64 * 1024 * 1024) throw Error('تجاوز حجم النسخة الحد');
  const imported = JSON.parse(await file.text());
  equal(imported, backup);
  equal(await readBackupV3(imported, repeat), snapshot);
  const { key, recoveryKey, bundle } = await newBundle();
  const entries: { kind: string; id: string; body: string }[] = [];
  for (const item of items) {
    const { id, createdAt, updatedAt, ...fields } = item;
    const packed = await packItem(key, fields, id);
    entries.push({ kind: 'item', id, body: packed.encryptedSecretsPayload });
  }
  for (const cat of categories)
    entries.push({
      kind: 'category',
      id: cat.id,
      body: await seal(key, 'category/' + cat.id, cat.name),
    });
  let seq = 0;
  for (let i = 0; i < entries.length; ) {
    const chunk = entries.slice(i, i + 50);
    while (chunk.length > 1 && JSON.stringify(chunk).length > 3000000) chunk.pop();
    const response = await post<{ entries: typeof entries }>('stage', {
      operation,
      ticket,
      seq: seq++,
      entries: chunk,
    });
    equal(response.entries, chunk);
    for (const e of response.entries) {
      if (i < items.length) {
        const { id, categoryId, createdAt, updatedAt } = items[i];
        equal(
          await unpackItem(recoveryKey, {
            id,
            categoryId,
            createdAt,
            updatedAt,
            title: 'v3',
            isFavorite: false,
            urls: [],
            encryptedSecretsPayload: e.body,
          }),
          items[i],
        );
      } else equal(await open(recoveryKey, 'category/' + e.id, e.body), categories[i - items.length].name);
      i++;
    }
  }
  await ask(
    'اعتماد الترقية',
    [],
    'تمت مطابقة جميع العناصر والتصنيفات والنسخة. ستُلغى الجلسات والاعتمادات القديمة بعد النجاح.',
  );
  const confirmed = await hexDigest(JSON.stringify(entries));
  try {
    const result = await post<{ ok: boolean }>('commit', { operation, ticket, pin, bundle, confirmed });
    if (!result.ok) throw Error('لم تصل نتيجة الترحيل');
  } catch {
    const status = await post<{ committed: boolean }>('status', { operation, ticket }).catch(() => null);
    if (!status) throw Error('تعذر تأكيد النتيجة. احتفظ بالنسخة وبمواد الاسترداد وأعد فتح الخزنة للتحقق من الجيل النشط.');
    if (!status.committed) throw Error('لم يتم اعتماد الترقية. بقيت البيانات السابقة دون تغيير.');
  }
}
