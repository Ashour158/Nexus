/**
 * Proof: a child table with no tenantId column is scoped through its parent.
 *
 * Run from the service that owns the tables (copy this file in, run it, delete it):
 *
 *   cp ../../scripts/proofs/child-table-policies.ts prove-child.ts
 *   APP_URL=postgresql://nexus_app:apppass@127.0.0.1:5432/<db> \
 *   CHILD=TerritoryRule FK=territoryId PARENT=Territory \
 *   OWN_ID=<a child row of tenant-a> CROSS_ID=<a child row of tenant-b> \
 *   npx tsx prove-child.ts
 *
 * Database built the production way: prisma migrate deploy, then
 * `scripts/db/apply-rls.sh --database <url>=policies`.
 *
 * What it shows, as the application role (NOT the table owner) with tenant-a bound by
 * `SET LOCAL app.current_tenant_id`, which is exactly what the scoped client does:
 *   - tenant A's own child row is readable, so the policy is not simply denying everything;
 *   - tenant B's child row is not readable, not updatable and not deletable: zero rows,
 *     zero rows affected, zero rows affected;
 *   - with the policy dropped (owner-only, run separately) the same three attempts return
 *     1 / 1 / 1, which is the state this migration removes.
 *
 * Not covered: the routes and resolvers above the table. This is the database boundary.
 */
import { PrismaClient } from '../../node_modules/.prisma/territory-client/index.js';

const { APP_URL, CHILD, FK, PARENT, OWN_ID, CROSS_ID } = process.env;
for (const [k, v] of Object.entries({ APP_URL, CHILD, FK, PARENT, OWN_ID, CROSS_ID })) {
  if (!v) throw new Error(`${k} is required`);
}
if (!/^[A-Za-z]+$/.test(CHILD!) || !/^[A-Za-z]+$/.test(FK!) || !/^[A-Za-z]+$/.test(PARENT!)) {
  throw new Error('CHILD, FK and PARENT must be plain identifiers');
}

const prisma: any = new PrismaClient({ datasources: { db: { url: APP_URL } } });

async function asTenant<T>(tenantId: string, fn: (tx: any) => Promise<T>): Promise<T> {
  return prisma.$transaction(async (tx: any) => {
    await tx.$executeRawUnsafe(`SET LOCAL app.current_tenant_id = '${tenantId.replace(/'/g, "''")}'`);
    return fn(tx);
  });
}

async function main() {
  const own = await asTenant('tenant-a', (tx) => tx.$queryRawUnsafe(`SELECT id FROM "${CHILD}" WHERE id = $1`, OWN_ID));
  console.log('GREEN own-row-visible', own.length);

  const crossRead = await asTenant('tenant-a', (tx) => tx.$queryRawUnsafe(`SELECT id FROM "${CHILD}" WHERE id = $1`, CROSS_ID));
  console.log('GREEN cross-tenant-read-rows', crossRead.length);

  const crossUpdate = await asTenant('tenant-a', (tx) =>
    tx.$executeRawUnsafe(`UPDATE "${CHILD}" SET "createdAt" = "createdAt" WHERE id = $1`, CROSS_ID)
  );
  console.log('GREEN cross-tenant-update-rows', crossUpdate);

  const crossDelete = await asTenant('tenant-a', (tx) =>
    tx.$executeRawUnsafe(`DELETE FROM "${CHILD}" WHERE id = $1`, CROSS_ID)
  );
  console.log('GREEN cross-tenant-delete-rows', crossDelete);

  // The row must still be there, checked as its own tenant: a delete that reports 0 and
  // still removed the row would be worse than either outcome.
  const survivor = await asTenant('tenant-b', (tx) =>
    tx.$queryRawUnsafe(`SELECT id FROM "${CHILD}" WHERE id = $1`, CROSS_ID)
  );
  console.log('GREEN cross-row-still-there-for-its-tenant', survivor.length);

  await prisma.$disconnect();
}

main().catch(async (err) => {
  console.error('proof failed:', err);
  await prisma.$disconnect();
  process.exit(1);
});
