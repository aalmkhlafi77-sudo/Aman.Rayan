import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomInt } from 'node:crypto';
import { checkPin, makeVerifier } from '../server/security/verifier';
import { matches, parseBundle } from '../server/security/bundle';
import {
  backupV3,
  readBackupV3,
  openBox,
  packItem,
  unpackItem,
  randomCode,
  provision,
  seal,
  open,
} from '../src/services/v3';
import { readWorkbook } from '../src/services/workbook';
import { decodeOld } from '../src/services/migrate';
import { generateMasterVaultKey } from '../src/services/crypto';
import * as x from 'xlsx';

const pin = String(randomInt(100000, 999999));
test('Independent Argon2id salts and server-only pepper', async () => {
  process.env.AMAN_AUTH_PEPPER = randomCode();
  const a = await makeVerifier(pin),
    b = await makeVerifier(pin);
  assert.ok(a.salt !== b.salt && a.hash !== b.hash);
  assert.ok(await checkPin(pin, a.salt, a.hash));
  process.env.AMAN_AUTH_PEPPER = randomCode();
  assert.ok(!(await checkPin(pin, a.salt, a.hash)));
  delete process.env.AMAN_AUTH_PEPPER;
  await assert.rejects(() => makeVerifier(pin));
});
test('v3 recovery, separation, record binding and authenticated failure', async () => {
  process.env.AMAN_AUTH_PEPPER = randomCode();
  const phrase = 'sample-' + randomCode(),
    recovery = randomCode(),
    service = randomCode();
  const { key, recoveryKey, ...bundle } = await provision(phrase, recovery, service);
  const { box } = parseBundle(JSON.stringify(bundle));
  assert.ok(!key.extractable && !recoveryKey.extractable && matches(service, bundle.serviceHash));
  assert.ok(![phrase, recovery, service].some((s) => JSON.stringify(bundle).includes(s)));
  const verifier = await makeVerifier(pin);
  await assert.rejects(() => openBox(box, verifier.hash));
  await assert.rejects(() => openBox(box, pin));
  await assert.rejects(() => openBox(box, service, 'recovery'));
  const { key: restored, proof } = await openBox(box, recovery, 'recovery');
  assert.ok(matches(proof, bundle.proofHash));
  const value = randomCode();
  const packed = await packItem(key, {
    title: value,
    password: value,
    urls: [],
    apiKeys: [],
    tokens: [],
    licenseKeys: [],
    secretKeys: [],
    certificates: [],
    isFavorite: true,
  });
  assert.ok(!JSON.stringify(packed).includes(value));
  const row = { ...packed, createdAt: 'date', updatedAt: 'date' };
  assert.ok((await unpackItem(restored, row)).password === value);
  await assert.rejects(() => unpackItem(restored, { ...row, id: crypto.randomUUID() }));
  await assert.rejects(() =>
    unpackItem(restored, { ...row, encryptedSecretsPayload: row.encryptedSecretsPayload.slice(0, -4) }),
  );
  const fields = await Promise.all(Array.from({ length: 100 }, () => seal(key, 'test', value)));
  assert.equal(new Set(fields.map((f) => f.split(':')[1])).size, 100);
  await assert.rejects(() => open(key, 'different', fields[0]));
});
test('Backup v3 authenticates metadata and rejects a different passphrase', async () => {
  const pw = 'sample-' + randomCode(),
    data = { exportedAt: new Date().toISOString(), items: [], categories: [] };
  const b = await backupV3(data, pw);
  assert.deepEqual(await readBackupV3(b, pw), data);
  await assert.rejects(() => readBackupV3({ ...b, createdAt: 'changed' }, pw));
  await assert.rejects(() => readBackupV3(b, randomCode()));
});
test('Legacy migration stops instead of substituting a blank secret', async () => {
  const key = await generateMasterVaultKey();
  const input = {
    items: [{
      id: crypto.randomUUID(), title: 'test', username: null, email: null, encrypted_password: null,
      encrypted_notes: null, category_id: null, is_favorite: 0, created_at: '', updated_at: '',
      encrypted_payload: 'ENC:invalid', urls_json: '[]',
    }],
    categories: [],
    audit: [],
    settings: [],
  };
  await assert.rejects(() => decodeOld(key, input as unknown as Parameters<typeof decodeOld>[1]));
});
test('Excel roundtrip, structure, limits and formulas', () => {
  const book = x.utils.book_new();
  const sheet = x.utils.json_to_sheet([{ العنوان: 'اختبار' }]);
  x.utils.book_append_sheet(book, sheet, 'test');
  const write = () => x.write(book, { type: 'array', bookType: 'xlsx', compression: true });
  assert.equal(readWorkbook(write()).rows.length, 1);
  assert.throws(() => readWorkbook(new ArrayBuffer(5242881)));
  assert.throws(() => readWorkbook(new Uint8Array(randomBytes(10)).buffer));
  sheet.A1 = { t: 's', v: 'Title' };
  assert.equal(readWorkbook(write()).rows[0].Title, 'اختبار');
  sheet.A1 = { t: 's', v: 'العنوان' };
  sheet.A2 = { f: '1+1', t: 'n', v: 2 };
  assert.throws(() => readWorkbook(write()));
  sheet.A2 = { t: 's', v: 'sample' };
  sheet['!ref'] = 'A1:A5002';
  assert.throws(() => readWorkbook(write()));
});
