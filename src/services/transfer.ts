import type { BatchImportRequest } from '../adapters/AmanDataAdapter';
export const MAX_BATCH_ITEMS = 2000,
  MAX_BATCH_CATEGORIES = 200;
export const MAX_FILE_BYTES = 64 * 1024 * 1024;
export const MAX_PART_BYTES = 3 * 1024 * 1024; // keep room for framing below express.json's 4 MiB
// Expanded wire form adds per-record salt, IV, tag, padding and JSON metadata.
export const MAX_WIRE_BYTES = MAX_FILE_BYTES * 3;
export type Part = Pick<BatchImportRequest, 'items' | 'categories'>;
const bytes = (v: unknown) => new TextEncoder().encode(JSON.stringify(v)).length;
function fail(): never {
  throw Error('بيانات الدفعة أو حجمها غير صالح. لم تُحذف أي سجلات.');
}
const id = (v: unknown) => typeof v === 'string' && v.trim() === v && v.length > 0 && v.length <= 36;
function date(v: unknown) {
  if (typeof v !== 'string' || !Number.isFinite(Date.parse(v))) return false;
  const d = new Date(v);
  return d.getUTCFullYear() >= 1000 && d.getUTCFullYear() <= 9999 && d.getUTCMilliseconds() === 0;
}
export function validCategory(name: unknown): name is string {
  return (
    typeof name === 'string' &&
    name.length <= 4096 &&
    /^ENC:[A-Za-z0-9+/]{16}:[A-Za-z0-9+/=]{68,}$/.test(name)
  );
}
export function validItem(body: Record<string, unknown>) {
  return (
    body &&
    id(body.id) &&
    body.title === 'v3' &&
    !body.username &&
    !body.email &&
    !body.encryptedPassword &&
    !body.encryptedNotes &&
    Array.isArray(body.urls) &&
    !body.urls.length &&
    body.isFavorite === false &&
    (!body.categoryId || id(body.categoryId)) &&
    typeof body.encryptedSecretsPayload === 'string' &&
    body.encryptedSecretsPayload.length < 2000000 &&
    /^ENC:[A-Za-z0-9+/]{16}:[A-Za-z0-9+/=]{68,}$/.test(body.encryptedSecretsPayload)
  );
}
export function validatePart(p: Part, restore: boolean) {
  if (
    !Array.isArray(p?.items) ||
    !Array.isArray(p.categories) ||
    p.items.length > MAX_BATCH_ITEMS ||
    p.categories.length > MAX_BATCH_CATEGORIES ||
    bytes(p) > MAX_PART_BYTES
  )
    fail();
  for (const c of p.categories)
    if (!id(c?.id) || !validCategory(c.name) || (restore && !date((c as { createdAt?: string }).createdAt)))
      fail();
  for (const t of p.items)
    if (
      !validItem(t) ||
      (t.categoryId != null && !id(t.categoryId)) ||
      (restore && (!date(t.createdAt) || !date(t.updatedAt)))
    )
      fail();
}
export function splitTransfer(data: BatchImportRequest) {
  const parts: Part[] = [];
  let part: Part = { categories: [], items: [] },
    size = bytes(part),
    total = 0;
  function push() {
    validatePart(part, data.source === 'aman_restore');
    total += bytes(part);
    if (total > MAX_WIRE_BYTES) fail();
    parts.push(part);
    part = { categories: [], items: [] };
    size = bytes(part);
  }
  const seen = new Set<string>();
  for (const type of ['categories', 'items'] as const) {
    const limit = type === 'items' ? MAX_BATCH_ITEMS : MAX_BATCH_CATEGORIES;
    seen.clear();
    for (const row of data[type]) {
      if (!row.id || seen.has(row.id)) fail();
      seen.add(row.id);
      const n = bytes(row) + 1;
      if (part[type].length === limit || size + n > MAX_PART_BYTES) push();
      size += n;
      if (type === 'items') part.items.push(row as Part['items'][number]);
      else part.categories.push(row as Part['categories'][number]);
    }
  }
  if (part.items.length || part.categories.length || !parts.length) push();
  return parts;
}
