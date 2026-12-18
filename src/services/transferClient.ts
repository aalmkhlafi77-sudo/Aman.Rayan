import type { BatchImportRequest } from '../adapters/AmanDataAdapter';
import { splitTransfer } from './transfer';
type Send = (url: string, body: object) => Promise<{ operation?: string; state?: string; ok?: boolean }>;
export class TransferError extends Error {
  constructor(
    public state: 'unknown' | 'cancelled' | 'committed',
    reason?: string,
  ) {
    super(
      state === 'committed'
        ? 'تم الحفظ وتعذر تحديث العرض. أعد فتح الخزنة ولا تكرر العملية.'
        : state === 'unknown'
          ? 'تعذر تأكيد الحفظ. سيجري التحقق عند إعادة فتح الخزنة.'
          : 'لم تُعتمد العملية. ' + (reason || ''),
    );
  }
}
export async function resolveTransfer(send: Send, operation: string) {
  const r = await send('/api/transfer/resolve', { operation }).catch(() => null);
  if (r?.state !== 'committed' && r?.state !== 'cancelled') throw new TransferError('unknown');
  return r.state;
}
export async function runTransfer(
  data: BatchImportRequest,
  send: Send,
  ask: () => Promise<string>,
  remember: (id: string) => void,
  forget: (id: string) => void,
) {
  const parts = splitTransfer(data);
  const restore = data.source === 'aman_restore';
  const pin = restore ? await ask() : undefined;
  const { operation } = await send('/api/transfer/start', {
    source: data.source,
    replaceExisting: data.replaceExisting,
    fingerprint: data.fingerprint,
    parts: parts.length,
    items: data.items.length,
    categories: data.categories.length,
  });
  if (!operation) throw Error('تعذر بدء العملية');
  for (const [seq, part] of parts.entries()) {
    const r = await send('/api/transfer/stage', { operation, seq, part });
    if (!r.ok) throw Error('تعذر التحقق من الدفعة');
  }
  // Persist only a non-secret receipt ID before the one request that can change the vault.
  remember(operation);
  try {
    const result = await send(restore ? '/api/restore' : '/api/vault/import', { operation, pin });
    if (result.state !== 'committed') throw Error('تعذر تأكيد الحفظ');
  } catch (e) {
    const state = await resolveTransfer(send, operation);
    if (state === 'cancelled') {
      forget(operation);
      throw new TransferError(state, e instanceof Error ? e.message : undefined);
    }
  }
  try {
    forget(operation);
  } catch {
    throw new TransferError('committed');
  }
}
