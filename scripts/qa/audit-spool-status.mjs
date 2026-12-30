// Pipe into the source container with node --input-type=module. No key
// access or record contents are needed to measure retention and capacity.
import { readdir, stat } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
const root = process.env.AUDIT_SPOOL_DIR;
if (!root || !isAbsolute(root)) throw Error('Missing absolute AUDIT_SPOOL_DIR');
const services = (await readdir(root, { withFileTypes: true })).filter(s => s.isDirectory());
if (!services.length) throw Error('No spool service directories found');
for (const service of services) {
  const dir = join(root, service.name);
  const counts = { ready: 0, leased: 0, expired: 0, incomplete: 0, unexpected: 0, changedDuringScan: 0 };
  let oldestSeconds = 0;
  for (const slot of await readdir(dir, { withFileTypes: true })) {
    if (slot.name.startsWith('.probe-')) continue;
    if (!slot.isDirectory() || !/^\d+$/.test(slot.name)) { counts.unexpected++; continue; }
    try {
      const path = join(dir, slot.name);
      const files = await readdir(path);
      if (!files.length || (files.length === 1 && files[0] === '.writing')) {
        counts.incomplete++;
        continue;
      }
      if (files.length !== 1) { counts.unexpected++; continue; }
      const [file] = files;
      const lease = /^lease-(\d+)-/.exec(file);
      if (!lease && file !== 'ready') { counts.unexpected++; continue; }
      const age = Date.now() - (await stat(join(path, file))).mtimeMs;
      oldestSeconds = Math.max(oldestSeconds, Math.floor(age / 1000));
      if (!lease) counts.ready++;
      else if (Number(lease[1]) <= Date.now()) counts.expired++;
      else counts.leased++;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      counts.changedDuringScan++;
    }
  }
  console.log(JSON.stringify({ service: service.name, ...counts, oldestSeconds }));
}
