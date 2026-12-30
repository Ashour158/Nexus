import { randomInt, randomUUID } from 'node:crypto';
import { mkdir, open, readdir, readFile, rename, rmdir, unlink } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { auditCodec, type AuditRecovery } from './audit-recovery.js';

const missing = (err: unknown) => (err as NodeJS.ErrnoException)?.code === 'ENOENT';

async function syncDirectory(path: string) {
  // Linux production mounts support directory sync. Windows does not open
  // directory descriptors for this purpose.
  if (process.platform === 'win32') return;
  const dir = await open(path, 'r');
  try { await dir.sync(); } finally { await dir.close(); }
}

/** Each service uses its own directory and authenticated encryption context.
 * mkdir reserves a slot atomically across replicas. Only fully synced, renamed
 * records are publishable. A process dying before the rename leaves an
 * incomplete slot for inspection, never a partial event at the consumer.
 */
export async function auditSpool(
  root: string, service: string, secret: string | undefined, capacity = 5000,
): Promise<AuditRecovery> {
  if (!isAbsolute(root) || !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(service) ||
      !secret || secret.length < 32 || !Number.isSafeInteger(capacity) || capacity < 1) {
    throw new Error('Expected an absolute audit spool, service name and stable audit key');
  }
  const codec = auditCodec('audit:disk:v1:' + service, secret);
  const directory = join(root, service);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  // Fail startup on a read-only or incorrectly owned volume.
  const probe = join(directory, '.probe-' + randomUUID());
  await mkdir(probe, { mode: 0o700 });
  await rmdir(probe);
  await syncDirectory(root);
  await syncDirectory(directory);

  let cursor = randomInt(capacity);
  let scan: string[] = [];
  async function reserve() {
    // Usually one mkdir. When full, avoid thousands of failing syscalls.
    let occupied: Set<string> | undefined;
    const start = cursor;
    cursor = (cursor + 1) % capacity;
    for (let i = 0; i < capacity; i++) {
      const name = String((start + i) % capacity);
      if (occupied?.has(name)) continue;
      const slot = join(directory, name);
      try {
        await mkdir(slot, { mode: 0o700 });
        return slot;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
        occupied ??= new Set(await readdir(directory));
      }
    }
    throw new Error('Audit disk spool capacity exceeded');
  }
  return {
    async save(event) {
      const value = codec.seal(event);
      if (value.length > 65536) throw new Error('Audit event exceeds disk record limit');
      const slot = await reserve();
      const pending = join(slot, '.writing');
      let committed = false;
      try {
        const file = await open(pending, 'wx', 0o600);
        try {
          await file.writeFile(value);
          await file.sync();
        } finally { await file.close(); }
        // A sibling process can claim and remove the slot immediately after
        // the rename. Hold its descriptor across the publication boundary.
        const dir = process.platform === 'win32' ? null : await open(slot, 'r');
        try {
          await rename(pending, join(slot, 'ready'));
          committed = true;
          await dir?.sync();
        } finally { await dir?.close(); }
        await syncDirectory(directory);
      } catch (err) {
        if (!committed) {
          await unlink(pending).catch(() => undefined);
          await rmdir(slot).catch(() => undefined);
        }
        throw err;
      }
    },
    async claim(leaseMs) {
      if (!scan.length) {
        scan = (await readdir(directory, { withFileTypes: true }))
          .filter(entry => entry.isDirectory() && /^\d+$/.test(entry.name))
          .map(entry => entry.name);
      }
      while (scan.length) {
        const slot = join(directory, scan.pop()!);
        const lease = join(slot, 'lease-' + (Date.now() + leaseMs) + '-' + randomUUID());
        try {
          const ready = (await readdir(slot)).find(name => name === 'ready' ||
            (name.startsWith('lease-') && Number(name.split('-')[1]) <= Date.now()));
          if (!ready) continue;
          await rename(join(slot, ready), lease);
          const event = codec.open(await readFile(lease, 'utf8'));
          return {
            event,
            async acknowledge() {
              // Never delete a claim owned by a later replica.
              await unlink(lease);
              await rmdir(slot);
              await syncDirectory(directory);
            },
          };
        } catch (err) {
          if (!missing(err)) throw err;
        }
      }
      return null;
    },
  };
}
