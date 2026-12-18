import type { BackupStorage } from "./backup";

// Scoped to one adapter invocation, never shared across accounts or workers.
// Only remote readbacks enter the cache; uploads still require an independent read.
export function cacheBackupReads(store: BackupStorage, maxBytes = 64 * 1024 * 1024): BackupStorage {
  const files = new Map<string, Buffer>();
  let size = 0;
  return {
    async put(path, bytes, mime) {
      const previous = files.get(path);
      if (previous) { size -= previous.length; files.delete(path); }
      await store.put(path, bytes, mime);
    },
    async get(path, options) {
      const previous = files.get(path);
      if (previous && !options?.fresh) return Buffer.from(previous);
      const bytes = await store.get(path, options);
      if (previous) { size -= previous.length; files.delete(path); }
      if (bytes.length <= maxBytes) {
        while (size + bytes.length > maxBytes) {
          const oldest = files.keys().next().value!;
          size -= files.get(oldest)!.length;
          files.delete(oldest);
        }
        files.set(path, Buffer.from(bytes)); size += bytes.length;
      }
      return Buffer.from(bytes);
    },
  };
}
