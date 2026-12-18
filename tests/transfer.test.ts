import test from 'node:test';
import assert from 'node:assert/strict';
import { splitTransfer, validatePart, MAX_PART_BYTES } from '../src/services/transfer';
import { runTransfer, TransferError } from '../src/services/transferClient';
const stamp = '2025-01-01T00:00:00.000Z';
const row = (i: number) => ({
  id: String(i),
  title: 'v3',
  urls: [],
  isFavorite: false,
  createdAt: stamp,
  updatedAt: stamp,
  encryptedSecretsPayload: 'ENC:' + 'a'.repeat(16) + ':' + 'b'.repeat(80),
});
const payload = { source: 'aman_restore' as const, replaceExisting: true, items: [row(0)], categories: [] };
test('R02 counts, order, dates and byte bounds', () => {
  for (const n of [1999, 2000, 2001, 4101]) {
    const data = {
      ...payload,
      items: Array.from({ length: n }, (_, i) => row(i)),
      categories: Array.from({ length: 201 }, (_, i) => ({
        id: String(i),
        name: row(i).encryptedSecretsPayload,
        createdAt: stamp,
      })),
    };
    const parts = splitTransfer(data);
    for (const part of parts) {
      validatePart(part, true);
      assert.ok(part.items.length <= 2000 && part.categories.length <= 200);
    }
    assert.deepEqual(
      parts.flatMap((p) => p.items),
      data.items,
    );
    assert.deepEqual(
      parts.flatMap((p) => p.categories),
      data.categories,
    );
  }
  const large = splitTransfer({
    ...payload,
    items: [1, 2, 3].map((i) => ({
      ...row(i),
      encryptedSecretsPayload: row(i).encryptedSecretsPayload + 'x'.repeat(1600000),
    })),
  });
  assert.ok(large.length > 1 && large.every((p) => Buffer.byteLength(JSON.stringify(p)) <= MAX_PART_BYTES));
  assert.throws(() => splitTransfer({ ...payload, items: [row(0), row(0)] }));
  assert.throws(() => splitTransfer({ ...payload, items: [{ ...row(1), createdAt: 'invalid' }] }));
});
test('R01 commit uncertainty resolves once and never resubmits on response loss', async () => {
  for (const state of ['committed', 'cancelled', 'offline']) {
    let commits = 0,
      resolves = 0,
      remembered = false;
    const send = async (path: string) => {
      if (path === '/api/transfer/start') return { operation: crypto.randomUUID() };
      if (path === '/api/transfer/stage') return { ok: true };
      if (path === '/api/restore') {
        commits++;
        throw Error('lost response');
      }
      resolves++;
      if (state === 'offline') throw Error();
      return { state };
    };
    const call = runTransfer(
      payload,
      send,
      async () => '123456',
      () => {
        remembered = true;
      },
      () => {
        remembered = false;
      },
    );
    if (state === 'committed') await call;
    else
      await assert.rejects(
        call,
        (e: unknown) =>
          e instanceof TransferError && e.state === (state === 'offline' ? 'unknown' : 'cancelled'),
      );
    assert.equal(commits, 1);
    assert.equal(resolves, 1);
    assert.equal(remembered, state === 'offline');
  }
});
