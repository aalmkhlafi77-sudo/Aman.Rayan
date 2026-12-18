import { Router } from 'express';
import { randomUUID } from 'node:crypto';
import type { PoolConnection, RowDataPacket } from 'mysql2/promise';
import { withTransaction } from '../db/pool';
import { clearPinReservations, createRateLimiter } from '../middleware/security';
import { verifyPinConstantTime, safeTimingCompare, generateRandomToken } from '../security/crypto';
import { digest, makeVerifier } from '../security/verifier';
import { parseBundle, code } from '../security/bundle';

export const migration = Router();
async function snapshot(c: PoolConnection) {
  const [items] = await c.query<RowDataPacket[]>('SELECT * FROM vault_items ORDER BY id FOR UPDATE');
  const [categories] = await c.query<RowDataPacket[]>('SELECT * FROM categories ORDER BY id FOR UPDATE');
  const [settings] = await c.query<RowDataPacket[]>('SELECT * FROM app_settings ORDER BY id FOR UPDATE');
  const [audit] = await c.query<RowDataPacket[]>('SELECT * FROM audit_events ORDER BY id FOR UPDATE');
  return { items, categories, settings, audit };
}
function encrypted(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length < 2000000 &&
    /^ENC:[A-Za-z0-9+/]{16}:[A-Za-z0-9+/=]{68,}$/.test(value)
  );
}
export async function migrate(c: PoolConnection, step: string, input: Record<string, unknown>,ip?:string) {
  const [owners] = await c.query<RowDataPacket[]>('SELECT * FROM owner_security WHERE id=1 FOR UPDATE');
  const owner = owners[0];
  // A lost commit response can be reconciled without returning any key material.
  if (step === 'status') {
    const { operation, ticket } = input;
    if (typeof operation !== 'string' || !code(ticket)) throw Error('Missing ticket');
    const [receipts] = await c.execute<RowDataPacket[]>(
      'SELECT token_hash,source_hash FROM aman_migrations WHERE operation_id=? AND expires_at>UTC_TIMESTAMP()',
      [operation],
    );
    const receipt = receipts[0];
    if (!receipt || !safeTimingCompare(receipt.token_hash, digest(ticket))) throw Error('Expired');
    return { committed: safeTimingCompare(receipt.source_hash, digest('committed/' + ticket)) };
  }
  if (!owner || !/^ENC:/.test(owner.wrapped_master_key) || owner.pin_verifier.startsWith('argon2id:'))
    throw Error('Not legacy');
  if (step === 'begin') {
    const token = process.env.AMAN_MIGRATION_TOKEN;
    if (
      !token ||
      token.length < 32 ||
      token === process.env.AMAN_BOOTSTRAP_TOKEN ||
      typeof input.token !== 'string' ||
      !safeTimingCompare(input.token, token) ||
      typeof input.pin !== 'string' ||
      !/^\d{6}$/.test(input.pin) ||
      !verifyPinConstantTime(input.pin, owner.pin_salt, owner.pin_verifier)
    )
      throw Error('Owner required');
    const data = await snapshot(c),
      ticket = generateRandomToken(),
      operation = randomUUID();
    await c.query('DELETE FROM aman_migrations WHERE expires_at<=UTC_TIMESTAMP()');
    await c.execute(
      'INSERT INTO aman_migrations VALUES (?,?,?,DATE_ADD(UTC_TIMESTAMP(),INTERVAL 30 MINUTE))',
      [operation, digest(JSON.stringify({ owner, data })), digest(ticket)],
    );
    return { operation, ticket, data, wrapped: owner.wrapped_master_key, salt: owner.pin_salt };
  }
  const { operation, ticket } = input;
  if (typeof operation !== 'string' || !code(ticket)) throw Error('Missing ticket');
  const [jobs] = await c.execute<RowDataPacket[]>(
    'SELECT * FROM aman_migrations WHERE operation_id=? AND expires_at>UTC_TIMESTAMP() FOR UPDATE',
    [operation],
  );
  if (!jobs[0] || !safeTimingCompare(jobs[0].token_hash, digest(ticket))) throw Error('Expired');
  if (step === 'stage') {
    const { seq, entries } = input;
    if (
      typeof seq !== 'number' ||
      !Number.isSafeInteger(seq) ||
      seq < 0 ||
      seq > 100000 ||
      !Array.isArray(entries) ||
      !entries.length ||
      entries.length > 100
    )
      throw Error();
    for (const row of entries) {
      if (
        !row ||
        Object.keys(row).sort().join() !== 'body,id,kind' ||
        !['item', 'category'].includes(row.kind) ||
        typeof row.id !== 'string' ||
        row.id.length > 36 ||
        !encrypted(row.body)
      )
        throw Error();
    }
    const payload = JSON.stringify(entries);
    await c.execute('INSERT INTO aman_staging VALUES (?,?,?) ON DUPLICATE KEY UPDATE seq=seq', [
      operation,
      seq,
      payload,
    ]);
    const [rows] = await c.execute<RowDataPacket[]>(
      'SELECT payload FROM aman_staging WHERE operation_id=? AND seq=?',
      [operation, seq],
    );
    if (rows[0].payload !== payload) throw Error('Conflicting retry');
    return { entries: JSON.parse(rows[0].payload) };
  }
  if (
    step !== 'commit' ||
    typeof input.pin !== 'string' ||
    !/^\d{6}$/.test(input.pin) ||
    !verifyPinConstantTime(input.pin, owner.pin_salt, owner.pin_verifier)
  )
    throw Error();
  const bundle = parseBundle(input.bundle);
  const data = await snapshot(c);
  if (digest(JSON.stringify({ owner, data })) !== jobs[0].source_hash) throw Error('Concurrent change');
  const [parts] = await c.execute<RowDataPacket[]>(
    'SELECT seq,payload FROM aman_staging WHERE operation_id=? ORDER BY seq FOR UPDATE',
    [operation],
  );
  const entries = parts.flatMap((part, i) => {
    if (part.seq !== i) throw Error('Missing batch');
    return JSON.parse(part.payload);
  });
  if (
    entries.length !== data.items.length + data.categories.length ||
    input.confirmed !== digest(JSON.stringify(entries))
  )
    throw Error('Unconfirmed');
  let i = 0;
  for (const row of data.items) {
    const e = entries[i++];
    if (e.kind !== 'item' || e.id !== row.id) throw Error('Record drift');
    await c.execute(
      "UPDATE vault_items SET title='v3',username=NULL,email=NULL,encrypted_password=NULL,encrypted_notes=NULL,urls_json='[]',is_favorite=0,encrypted_payload=? WHERE id=?",
      [e.body, row.id],
    );
  }
  for (const row of data.categories) {
    const e = entries[i++];
    if (e.kind !== 'category' || e.id !== row.id) throw Error('Category drift');
    await c.execute('UPDATE categories SET name=? WHERE id=?', [e.body, row.id]);
  }
  const saved = await snapshot(c);
  if (
    saved.items.length !== data.items.length ||
    saved.categories.length !== data.categories.length ||
    JSON.stringify(saved.settings) !== JSON.stringify(data.settings) ||
    JSON.stringify(saved.audit) !== JSON.stringify(data.audit) ||
    saved.items.some(
      (r, j) =>
        r.id !== data.items[j].id ||
        r.encrypted_payload !== entries[j].body ||
        r.category_id !== data.items[j].category_id ||
        +r.updated_at !== +data.items[j].updated_at ||
        +r.created_at !== +data.items[j].created_at,
    ) ||
    saved.categories.some(
      (r, j) =>
        r.id !== data.categories[j].id ||
        r.name !== entries[j + data.items.length].body ||
        +r.created_at !== +data.categories[j].created_at,
    )
  )
    throw Error('Readback failed');
  const { salt, hash } = await makeVerifier(input.pin);
  await c.execute(
    'UPDATE owner_security SET pin_verifier=?,pin_salt=?,wrapped_master_key=?,updated_at=UTC_TIMESTAMP() WHERE id=1',
    [hash, salt, JSON.stringify(bundle)],
  );
  // Only the verified, atomic change of generation ends the legacy PIN window.
  await clearPinReservations(c,ip);
  await c.query('DELETE FROM sessions');
  await c.query('DELETE FROM biometric_credentials');
  await c.query('DELETE FROM webauthn_challenges');
  await c.execute('DELETE FROM aman_migrations WHERE operation_id<>?', [operation]);
  await c.execute('DELETE FROM aman_staging WHERE operation_id=?', [operation]);
  // Replace the source fingerprint with a domain-separated receipt for 30 minutes.
  await c.execute(
    'UPDATE aman_migrations SET source_hash=?,expires_at=DATE_ADD(UTC_TIMESTAMP(),INTERVAL 30 MINUTE) WHERE operation_id=?',
    [digest('committed/' + ticket), operation],
  );
  await c.execute(
    "INSERT INTO audit_events VALUES (?,'pin_changed','اكتمال ترحيل التشفير وإبطال الجلسات القديمة',UTC_TIMESTAMP())",
    [randomUUID()],
  );
  return { ok: true };
}
migration.post('/begin', createRateLimiter(5, 900000, 'migration', true));
migration.post('/:step', async (req, res) => {
  try {
    res.json(await withTransaction((c) => migrate(c, req.params.step, req.body,req.ip)));
  } catch {
    res
      .status(409)
      .json({ error: 'تعذر اعتماد الترحيل. تحقق من الهوية والإصدار وحالة العملية قبل إعادة المحاولة.' });
  }
});
