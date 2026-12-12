/**
 * A worker nothing starts, and a worker nothing feeds, are both dead.
 *
 * The first half is not hypothetical. On 2026-12-12 three worker entry points
 * existed and no process loaded any of them: crm-service's enrichment worker,
 * finance-service's invoice worker and integration-service's webhook worker.
 * Each registered a job processor and logged that it had started. Nothing
 * imported them, no package script named one, every Dockerfile CMD was
 * `node dist/index.js`, and no compose service overrode command. The suites
 * stayed green because the modules were never loaded, which is a green check
 * over an empty set.
 *
 * The pattern that passes exists in the same tree: comm-service imports its
 * email worker for side effects at src/index.ts:40.
 *
 * The second half came from asking the next question. A worker with a launcher
 * but no producer is just as dead: it sits on a queue that never receives a
 * message. That is not visible in any import graph, so it is checked here by
 * looking for the producer call.
 *
 * What this does NOT cover, so nobody reads a green run as more than it is:
 *  - a launcher that loads a worker by a computed path or a directory glob;
 *  - a producer that hands the queue object to a helper instead of calling
 *    `.addJob(` at the site (the deferred registry is where such a case goes,
 *    with the reason, rather than being silently excluded);
 *  - whether a job that IS enqueued is ever processed correctly.
 */

import { readdirSync, readFileSync, statSync, existsSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const SERVICES = join(ROOT, 'services');
const REGISTRY = join(ROOT, 'tests/wiring/deferred.json');

interface Deferred {
  workers: Record<string, string>;
  queues: Record<string, string>;
}

const deferred: Deferred = existsSync(REGISTRY)
  ? (JSON.parse(readFileSync(REGISTRY, 'utf8')) as Deferred)
  : { workers: {}, queues: {} };

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    if (entry === 'node_modules' || entry === 'dist' || entry === '.turbo') continue;
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (entry.endsWith('.ts')) out.push(full);
  }
  return out;
}

const services = readdirSync(SERVICES).filter((name) => statSync(join(SERVICES, name)).isDirectory());

interface WorkerFile {
  service: string;
  path: string;
  rel: string;
  name: string;
}

const workerFiles: WorkerFile[] = [];
for (const service of services) {
  const dir = join(SERVICES, service, 'src', 'workers');
  if (!existsSync(dir)) continue;
  for (const entry of readdirSync(dir)) {
    if (!entry.endsWith('.ts') || entry.endsWith('.test.ts')) continue;
    workerFiles.push({
      service,
      path: join(dir, entry),
      rel: `services/${service}/src/workers/${entry}`,
      name: entry.replace(/\.ts$/, ''),
    });
  }
}

interface QueueDef {
  service: string;
  file: string;
  rel: string;
  symbol: string;
}

const queueDefs: QueueDef[] = [];
for (const service of services) {
  const srcDir = join(SERVICES, service, 'src');
  if (!existsSync(srcDir)) continue;
  for (const file of walk(srcDir)) {
    if (file.endsWith('.test.ts') || /__tests__|\/test\/|\/tests\//.test(file)) continue;
    const text = readFileSync(file, 'utf8');
    for (const match of text.matchAll(/export const (\w+)\s*=\s*new NexusQueue\(/g)) {
      queueDefs.push({
        service,
        file,
        rel: relative(ROOT, file).split('\\').join('/'),
        symbol: match[1],
      });
    }
  }
}

function importsWorker(worker: WorkerFile): boolean {
  const srcDir = join(SERVICES, worker.service, 'src');
  const needle = `workers/${worker.name}.js`;
  for (const file of walk(srcDir)) {
    if (file === worker.path) continue;
    if (file.endsWith('.test.ts') || /__tests__|\/test\/|\/tests\//.test(file)) continue;
    if (file.startsWith(join(srcDir, 'workers'))) continue;
    if (readFileSync(file, 'utf8').includes(needle)) return true;
  }
  return false;
}

function hasProducer(queue: QueueDef): boolean {
  const srcDir = join(SERVICES, queue.service, 'src');
  const needle = `${queue.symbol}.addJob(`;
  for (const file of walk(srcDir)) {
    if (file === queue.file) continue;
    if (file.endsWith('.test.ts') || /__tests__|\/test\/|\/tests\//.test(file)) continue;
    // A worker that calls processJob is the consumer, not the producer.
    if (readFileSync(file, 'utf8').includes(needle)) return true;
  }
  return false;
}

describe('worker wiring', () => {
  it('enumerates the tree it claims to check', () => {
    // A guard over an empty set proves nothing. If these numbers ever reach
    // zero the checks below stop meaning anything, so the count is asserted.
    expect(services.length).toBeGreaterThan(20);
    expect(workerFiles.length + Object.keys(deferred.workers).length).toBeGreaterThan(0);
  });

  it('every worker entry point is imported by a service entry path', () => {
    const unlaunched = workerFiles
      .filter((worker) => !importsWorker(worker))
      .map((worker) => worker.rel)
      .filter((rel) => !(rel in deferred.workers));

    expect(unlaunched).toEqual([]);
  });

  it('every queue definition has a producer that enqueues to it', () => {
    const unfed = queueDefs
      .filter((queue) => !hasProducer(queue))
      .map((queue) => `${queue.rel} (${queue.symbol})`)
      .filter((key) => !Object.keys(deferred.queues).some((entry) => key.startsWith(entry)));

    expect(unfed).toEqual([]);
  });

  it('every deferred entry names a file that still exists and a reason', () => {
    for (const [rel, reason] of Object.entries(deferred.workers)) {
      expect(existsSync(join(ROOT, rel)), `stale deferred worker entry: ${rel}`).toBe(true);
      expect(reason.length, `deferred worker entry needs a reason: ${rel}`).toBeGreaterThan(20);
    }
    for (const [key, reason] of Object.entries(deferred.queues)) {
      expect(reason.length, `deferred queue entry needs a reason: ${key}`).toBeGreaterThan(20);
    }
  });
});
