import type { RequestHandler, Router } from 'express';
import { randomUUID } from 'node:crypto';
import type { PoolConnection, RowDataPacket } from 'mysql2/promise';
import { withTransaction, toSqlDateTime } from '../db/pool';
import { code } from '../security/bundle';
import { MAX_WIRE_BYTES, validatePart, type Part } from '../../src/services/transfer';

type Manifest = {
  source: 'aman_restore' | 'excel';
  replaceExisting: boolean;
  fingerprint?: string;
  parts: number;
  items: number;
  categories: number;
};
function reject(): never {
  throw Error('Invalid transfer');
}
function manifest(input: Manifest) {
  const { source, replaceExisting, fingerprint, parts, items, categories } = input;
  if (
    !['aman_restore', 'excel'].includes(source) ||
    typeof replaceExisting !== 'boolean' ||
    (source === 'excel' && (replaceExisting || !code(fingerprint))) ||
    ![parts, items, categories].every((n) => Number.isSafeInteger(n) && n >= 0 && n <= MAX_WIRE_BYTES) ||
    parts < 1 ||
    parts > Math.max(1, items + categories)
  )
    reject();
  return {
    source,
    replaceExisting,
    parts,
    items,
    categories,
    fingerprint: source === 'excel' ? fingerprint : undefined,
  };
}
type TransferRow = RowDataPacket & {
  session_id: string;
  manifest: string;
  state: 'committed' | 'pending' | 'cancelled';
  active: number;
};
async function lookup(c: PoolConnection, op: string, resolving: boolean) {
  if (typeof op !== 'string' || !/^[-a-f0-9]{36}$/.test(op)) reject();
  const [rows] = await c.execute<TransferRow[]>(
    'SELECT *, expires_at>UTC_TIMESTAMP() AS active FROM aman_transfers WHERE operation=? FOR UPDATE',
    [op],
  );
  // Only reconciliation may consult the permanent audit proof. No receipt = no write.
  if (!rows.length && resolving) {
    const [proof] = await c.execute<RowDataPacket[]>(
      "SELECT id FROM audit_events WHERE id=? AND action IN ('restore','excel_import')", [op],
    );
    if (proof.length) return null;
  }
  if (!rows.length) reject();
  return rows[0];
}
async function finish(c: PoolConnection, op: string, state: 'committed' | 'cancelled') {
  await c.execute('UPDATE aman_transfers SET state=? WHERE operation=?', [state, op]);
  await c.execute('DELETE FROM aman_transfer_parts WHERE operation=?', [op]);
  return { state };
}
// Lock parents before children in the same order as stage/commit. Limit lock duration
// by processing one small batch per state. Other workers skip rows already in use.
export async function pruneTransfers(c: PoolConnection, pendingOnly = false) {
  for (const state of ['pending', 'cancelled', 'committed']) {
    const pending = state === 'pending';
    const cutoff = pending ? 'UTC_TIMESTAMP()' : 'UTC_TIMESTAMP() - INTERVAL 30 DAY';
    // Pre-upgrade committed receipts have unrelated audit UUIDs. Preserve that fixed
    // legacy set until an operator can establish an independent reconciliation proof.
    const proof = state === 'committed'
      ? "AND EXISTS (SELECT 1 FROM audit_events a WHERE a.id=CONVERT(aman_transfers.operation USING utf8mb4) COLLATE utf8mb4_unicode_ci AND a.action IN ('restore','excel_import'))"
      : '';
    const [jobs] = await c.execute<RowDataPacket[]>(
      `SELECT operation FROM aman_transfers WHERE state=? AND expires_at<=${cutoff} ${proof}
       ORDER BY expires_at,operation LIMIT 16 FOR UPDATE SKIP LOCKED`, [state],
    );
    for (const { operation } of jobs) {
      if (pending) await finish(c, operation, 'cancelled');
      else await c.execute('DELETE FROM aman_transfers WHERE operation=? AND state=?', [operation, state]);
    }
    if (pendingOnly) break;
  }
}

export function startTransferCleanup() {
  let running = false;
  async function sweep() {
    if (running) return;
    running = true;
    try {
      await withTransaction(c => pruneTransfers(c));
    } catch {
      console.warn('Transfer cleanup deferred until next interval');
    } finally {
      running = false;
    }
  }
  void sweep();
  return setInterval(sweep, 60_000).unref();
}

// resolve and commit serialize on the same row. A late commit can never follow cancellation.
export async function transfer(
  c: PoolConnection,
  sid: string,
  step: string,
  body: Record<string, unknown>,
) {
  if (!sid) reject();
  if (step === 'start') {
    const spec = manifest(body as unknown as Manifest),
      operation = randomUUID();
    await pruneTransfers(c, true);
    await c.execute(
      "INSERT INTO aman_transfers VALUES (?,?,?,'pending',UTC_TIMESTAMP()+INTERVAL 30 MINUTE)",
      [operation, sid, JSON.stringify(spec)],
    );
    return { operation };
  }
  const op = body.operation;
  if (typeof op !== 'string') reject();
  const job = await lookup(c, op, step === 'resolve');
  if (!job) return { state: 'committed' };
  if (step === 'resolve') {
    if (job.state !== 'pending') return { state: job.state };
    return finish(c, op, 'cancelled');
  }
  const spec: Manifest = JSON.parse(job.manifest);
  if (job.session_id !== sid || (step !== 'stage' && step !== spec.source)) reject();
  if (job.state !== 'pending') {
    if (step === 'stage') reject();
    return { state: job.state };
  }
  if (!job.active) reject();
  const restore = spec.source === 'aman_restore';
  if (step === 'stage') {
    const seq = body.seq,
      part = body.part as Part;
    if (typeof seq !== 'number') reject();
    if (!Number.isInteger(seq) || seq < 0 || seq >= spec.parts) reject();
    validatePart(part, restore);
    const payload = JSON.stringify(part);
    const [prior] = await c.execute<RowDataPacket[]>(
      'SELECT payload FROM aman_transfer_parts WHERE operation=? AND seq=?',
      [op, seq],
    );
    if (prior.length) {
      if (prior[0].payload !== payload) reject();
      return { ok: true };
    }
    const [usage] = await c.execute<RowDataPacket[]>(
      'SELECT COUNT(*) AS n, COALESCE(SUM(OCTET_LENGTH(payload)),0) AS bytes FROM aman_transfer_parts WHERE operation=?',
      [op],
    );
    if (Number(usage[0].n) !== seq || Number(usage[0].bytes) + Buffer.byteLength(payload) > MAX_WIRE_BYTES)
      reject();
    await c.execute('INSERT INTO aman_transfer_parts VALUES (?,?,?)', [op, seq, payload]);
    const [saved] = await c.execute<RowDataPacket[]>(
      'SELECT payload FROM aman_transfer_parts WHERE operation=? AND seq=?',
      [op, seq],
    );
    if (saved[0]?.payload !== payload) reject();
    return { ok: true };
  }
  // All writes, including the receipt and audit entry, share the caller's transaction.
  const now = toSqlDateTime();
  if (!restore) await c.execute('INSERT INTO aman_imports VALUES (?,UTC_TIMESTAMP())', [spec.fingerprint!]);
  if (spec.replaceExisting) {
    await c.query('DELETE FROM aman_imports');
    await c.query('DELETE FROM vault_items');
    await c.query('DELETE FROM categories');
  }
  const [existing] = await c.query<RowDataPacket[]>('SELECT id FROM categories');
  const ids = new Set(existing.map((r) => r.id));
  let items = 0,
    categories = 0;
  for (let i = 0; i < spec.parts; i++) {
    const [rows] = await c.execute<RowDataPacket[]>(
      'SELECT payload FROM aman_transfer_parts WHERE operation=? AND seq=?',
      [op, i],
    );
    if (!rows.length) reject();
    const part: Part = JSON.parse(rows[0].payload);
    validatePart(part, restore);
    for (const cat of part.categories) {
      const date = restore ? toSqlDateTime(new Date((cat as { createdAt?: string }).createdAt!)) : now;
      await c.execute('INSERT INTO categories(id,name,created_at) VALUES(?,?,?)', [
        cat.id!,
        cat.name,
        date,
      ]);
      categories++;
      ids.add(cat.id);
    }
    for (const item of part.items) {
      if (item.categoryId != null && !ids.has(item.categoryId)) reject();
      await c.execute(
        "INSERT INTO vault_items(id,title,urls_json,category_id,is_favorite,encrypted_payload,created_at,updated_at) VALUES(?,'v3','[]',?,0,?,?,?)",
        [
          item.id!,
          item.categoryId ?? null,
          item.encryptedSecretsPayload,
          restore ? toSqlDateTime(new Date(item.createdAt!)) : now,
          restore ? toSqlDateTime(new Date(item.updatedAt!)) : now,
        ],
      );
      items++;
    }
  }
  if (items !== spec.items || categories !== spec.categories) reject();
  const summary = restore ? `استعادة نسخة مشفرة (${items} عنصر)` : `استيراد من Excel (${items} عنصر)`;
  await c.execute('INSERT INTO audit_events(id,action,summary,created_at) VALUES(?,?,?,?)', [
    op,
    restore ? 'restore' : 'excel_import',
    summary,
    now,
  ]);
  return finish(c, op, 'committed');
}
export function installTransfers(router: Router, destructiveLimiter: RequestHandler) {
  const handle =
    (step: string): RequestHandler =>
    async (req, res) => {
      const sid = (req as import('../middleware/security').AuthenticatedRequest).sessionId;
      try {
        const result = await withTransaction((c) => transfer(c, sid!, step, req.body));
        res.json(result);
      } catch {
        res.status(409).json({ error: 'تعذر تأكيد العملية. تحقق من حالة الطلب أو وجود بيانات متعارضة.' });
      }
    };
  // Mounted after session and CSRF. /restore additionally passes the existing PIN gate.
  router.post('/transfer/start', handle('start'));
  router.post('/transfer/stage', handle('stage'));
  router.post('/transfer/resolve', handle('resolve'));
  router.post('/vault/import', handle('excel'));
  router.post('/restore', destructiveLimiter, handle('aman_restore'));
}
