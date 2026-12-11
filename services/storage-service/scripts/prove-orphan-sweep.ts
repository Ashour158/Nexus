/**
 * Proof: the orphan sweep removes the orphan and keeps the live object.
 *
 * Why this exists. The sweep's whole job is a delete, and every failure in it is
 * swallowed by design: a per-object error is caught, and a failing tick returns
 * {scanned: 0, removed: 0}. So "it ran" and "it did nothing" look the same from
 * outside, and the only way to know which is to run it against a bucket and a
 * database and look at what survived.
 *
 * What it needs:
 *   STORAGE_DATABASE_URL  the storage database, schema already migrated
 *
 * The MinIO client is a stand-in: this proves the reconciliation logic and the
 * tenant binding, not the object store. It lists two keys and records what the
 * sweep asks it to delete. A real MinIO would add a network dependency to a proof
 * about which objects are chosen.
 *
 * What it does NOT prove: the service as a process. `index.ts` awaits a Kafka
 * producer at boot and there is no broker here, so nothing here starts the HTTP
 * server or runs a container health probe.
 */
import { Readable } from 'node:stream';
import { Client } from 'pg';
import { createStoragePrisma } from '../src/prisma.js';
import { startOrphanCleanupPoller } from '../src/lib/orphan-cleanup.poller.js';

const ADMIN = process.env.STORAGE_DATABASE_URL;
if (!ADMIN) throw new Error('STORAGE_DATABASE_URL is required');

const TENANT = 'proof-tenant-0001';
const LIVE_KEY = `${TENANT}/DEAL/deal-1/live-file.pdf`;
const ORPHAN_KEY = `${TENANT}/DEAL/deal-1/orphan-file.pdf`;
const UNBOUND_KEY = `not-a-tenant-key.pdf`;

interface Result {
  name: string;
  ok: boolean;
  expected: string;
  actual: string;
}
const results: Result[] = [];
function record(name: string, ok: boolean, expected: string, actual: string): void {
  results.push({ name, ok, expected, actual });
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}`);
  if (!ok) {
    console.log(`       expected: ${expected}`);
    console.log(`       actual:   ${actual}`);
  }
}

/** A MinIO stand-in: lists fixed keys, records deletions. */
function fakeMinio(keys: string[]): {
  client: never;
  removed: string[];
} {
  const removed: string[] = [];
  const client = {
    listObjectsV2: () => {
      const twoDaysAgo = new Date(Date.now() - 48 * 60 * 60 * 1000);
      return Readable.from(keys.map((name) => ({ name, lastModified: twoDaysAgo })));
    },
    removeObject: async (_bucket: string, name: string) => {
      removed.push(name);
    },
  };
  return { client: client as never, removed };
}

async function main(): Promise<void> {
  const admin = new Client({ connectionString: ADMIN });
  await admin.connect();

  await admin.query(`DELETE FROM public."FileAttachment" WHERE "storedKey" IN ($1, $2)`, [LIVE_KEY, ORPHAN_KEY]);
  await admin.query(
    `INSERT INTO public."FileAttachment" (id,"tenantId","uploadedBy","entityType","entityId",filename,"storedKey","mimeType","sizeBytes","createdAt")
     VALUES ('proof-live-1', $1, 'proof-user', 'DEAL', 'deal-1', 'live-file.pdf', $2, 'application/pdf', 1234, now())`,
    [TENANT, LIVE_KEY]
  );

  const prisma = createStoragePrisma();
  const { client, removed } = fakeMinio([LIVE_KEY, ORPHAN_KEY, UNBOUND_KEY]);

  const poller = startOrphanCleanupPoller(prisma, client, 'proof-bucket', { enabled: true, intervalMs: 60_000 });
  poller.stop();

  const result = await poller.runOnce();

  record(
    'the orphan is removed and the live object is kept',
    result.removed === 1 && removed.length === 1 && removed[0] === ORPHAN_KEY,
    `removed = 1, and the only key deleted is ${ORPHAN_KEY}`,
    `removed = ${result.removed}, deleted = [${removed.join(', ')}]`
  );

  record(
    'a key with no tenant segment is skipped, not deleted',
    !removed.includes(UNBOUND_KEY),
    'the unbound key is not deleted',
    removed.includes(UNBOUND_KEY) ? 'the unbound key WAS deleted' : 'not deleted'
  );

  record(
    'the live object still has its database row',
    (
      await admin.query(`SELECT count(*)::int AS n FROM public."FileAttachment" WHERE "storedKey" = $1`, [LIVE_KEY])
    ).rows[0].n === 1,
    'the FileAttachment row is untouched',
    'row missing'
  );

  await admin.end();
  await prisma.$disconnect();

  const failed = results.filter((r) => !r.ok);
  console.log(
    `\n${results.length - failed.length}/${results.length} cases pass` +
      (failed.length ? `; ${failed.map((f) => f.name).join('; ')}` : '')
  );
  process.exit(failed.length === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error('proof harness error:', err);
  process.exit(1);
});
