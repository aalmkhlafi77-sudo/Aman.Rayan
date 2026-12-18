import { argon2id } from 'hash-wasm';
self.onmessage = async ({ data }) => {
  try {
    const bytes = await argon2id({
      ...data,
      iterations: 3,
      memorySize: 32768,
      parallelism: 1,
      hashLength: 32,
      outputType: 'binary',
    });
    self.postMessage(bytes);
    if (bytes instanceof Uint8Array) bytes.fill(0);
  } catch {
    self.postMessage(null);
  }
};
