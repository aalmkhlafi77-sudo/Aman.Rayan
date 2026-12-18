// Keep a bounded number of WebCrypto operations in flight. Publish only a complete snapshot.
export async function decryptBatch<T, R>(
  rows: T[], decrypt: (row: T) => Promise<R>, current: () => boolean,
): Promise<R[]> {
  const result: R[] = [];
  for (let i = 0; i < rows.length; i += 16) {
    if (!current()) throw Error('الخزنة مقفلة');
    const chunk = await Promise.all(rows.slice(i, i + 16).map(row => decrypt(row)));
    if (!current()) throw Error('الخزنة مقفلة');
    result.push(...chunk);
  }
  return result;
}
