/**
 * Proof: the outbox relay reads and updates every tenant's outbox as nexus_relay, and
 * the application role on the same database still sees only one tenant.
 *
 * Run from services/outbox-relay (copy this file in, run it, delete it):
 *
 *   cp ../../scripts/proofs/outbox-relay.ts prove-relay.ts
 *   RELAY_DATABASE_URL=postgresql://nexus_relay@127.0.0.1:5432/nexus_relay_proof \
 *   APP_DATABASE_URL=postgresql://nexus_app@127.0.0.1:5432/nexus_relay_proof \
 *   npx tsx prove-relay.ts
 *
 * The database is a *service* database, built the production way, because the relay has
 * no schema of its own: it connects to each service's database and reads that service's
 * "OutboxMessage". So: services/crm-service prisma migrate deploy, then
 * 20261210120200_app_role.sql, 20261210120000_tenant_isolation_rls.sql,
 * 20261212000000_sweeper_role.sql, 20261212000010_sweeper_table_grants.sql,
 * 20261210120300_relay_role.sql,
 * 20261210120310_relay_policy.sql, then the nexus_app schema/table grants.
 *
 * What it shows:
 *   - the relay's own query (findMany PENDING, no tenant predicate) returns both
 *     tenants' rows as nexus_relay - the cross-tenant read it exists to do;
 *   - the same rows carry two tenants, so this is a real cross-tenant read and not an
 *     empty table;
 *   - the relay marks one tenant's row PUBLISHED and leaves the other PENDING;
 *   - as nexus_app bound to tenant-a the same table returns only tenant-a's row;
 *   - as nexus_app with no tenant bound, the scoped client refuses rather than reading
 *     everything;
 *   - nexus_relay is NOSUPERUSER, not BYPASSRLS, and holds SELECT,UPDATE on
 *     "OutboxMessage" and nothing else.
 *
 * What it does not cover: the Kafka publish itself, the relay's pgbouncer connection,
 * or the preflight check that refuses a service URL naming nexus_relay.
 */
import { PrismaClient as RelayClient } from '../../node_modules/.prisma/outbox-relay-client/index.js';
import { PrismaClient as AppClient } from '../../node_modules/.prisma/crm-client/index.js';
import { createTenantScopedClient, runInTenantScope } from '@nexus/service-utils';
import { execFileSync } from 'node:child_process';

const relay = new RelayClient({ datasources: { db: { url: process.env.RELAY_DATABASE_URL } } }) as any;
const appBare = new AppClient({ datasources: { db: { url: process.env.APP_DATABASE_URL } } }) as any;
const appScoped = createTenantScopedClient(appBare) as any;

// Seeding and the role/privilege reads go through psql as the superuser: nexus_relay has
// no INSERT, and nexus_app must not seed the rows it is then denied.
const psql = (sql: string) =>
  execFileSync(
    'psql',
    ['-h', process.env.PGHOST ?? '127.0.0.1', '-U', process.env.PGUSER ?? 'postgres', '-d', 'nexus_relay_proof', '-tAc', sql],
    { encoding: 'utf8' }
  ).trim();

psql(`DELETE FROM "OutboxMessage";
      INSERT INTO "OutboxMessage" (id, topic, "tenantId", payload, headers, status, "createdAt", "updatedAt")
      VALUES ('msg-a', 'deal.updated', 'tenant-a', '{}', '{}', 'PENDING', now(), now()),
             ('msg-b', 'deal.updated', 'tenant-b', '{}', '{}', 'PENDING', now(), now());`);

// RED: the same relay query with the relay policy removed. The relay is not a superuser
// and does not bypass RLS, so the tenant_isolation policy matches nothing and the relay
// reads zero rows - it would publish nothing, silently, for every tenant. This is the
// state before 20261210120310_relay_policy.sql, and it is why the policy is load-bearing.
psql('DROP POLICY nexus_relay_outbox ON "OutboxMessage"');
const beforePolicy = await relay.outboxMessage.findMany({ where: { status: 'PENDING' }, select: { id: true } });
console.log('RED relay-rows-without-policy', beforePolicy.length);
psql('CREATE POLICY nexus_relay_outbox ON "OutboxMessage" TO nexus_relay USING (true) WITH CHECK (true)');
const afterPolicy = await relay.outboxMessage.findMany({ where: { status: 'PENDING' }, select: { id: true } });
console.log('GREEN relay-rows-with-policy', afterPolicy.length);

// GREEN: the relay's real query, unchanged - no tenant predicate, both tenants returned.
const relayPending = await relay.outboxMessage.findMany({
  where: { status: 'PENDING' },
  orderBy: { createdAt: 'asc' },
  take: 100,
  select: { id: true },
});
console.log('GREEN relay-pending-ids', JSON.stringify(relayPending.map((m: any) => m.id)));

// The relay client's model mirrors the shared shape and has no tenantId, so read the
// attribution with raw SQL: this is what makes the read above a cross-tenant one.
const attribution = await relay.$queryRaw`SELECT id, "tenantId" FROM "OutboxMessage" ORDER BY id`;
console.log('GREEN relay-sees-tenants', JSON.stringify(attribution));

// GREEN: the relay marks one tenant's row published and leaves the other alone.
const marked = await relay.outboxMessage.updateMany({
  where: { id: 'msg-a', status: 'PENDING' },
  data: { status: 'PUBLISHED', sentAt: new Date() },
});
console.log('GREEN relay-marked-published', marked.count);
console.log('GREEN rows-after-relay', psql(`SELECT id || '=' || status FROM "OutboxMessage" ORDER BY id`).replace(/\n/g, ' '));

// GREEN: the application role, bound to its own tenant, sees only its own row.
for (const tenantId of ['tenant-a', 'tenant-b']) {
  const rows = await runInTenantScope({ tenantId }, () =>
    appScoped.outboxMessage.findMany({ select: { id: true, status: true } })
  );
  console.log('GREEN app-tenant', tenantId, JSON.stringify(rows));
}

// RED: the same read with no tenant bound is refused, not answered with every row.
try {
  const rows = await appScoped.outboxMessage.findMany({ select: { id: true } });
  console.log('RED unbound-app-read-leaked', rows.length);
} catch (err) {
  console.log('RED unbound-app-read refused', (err as Error).message.slice(0, 90));
}

// GREEN: the relay role's reach is exactly the outbox table, and it is not a superuser.
console.log('GREEN relay-role super/bypassrls/createdb', psql(
  `SELECT rolsuper::text || '/' || rolbypassrls::text || '/' || rolcreatedb::text FROM pg_roles WHERE rolname = 'nexus_relay'`
));
console.log('GREEN relay-grants', psql(
  `SELECT string_agg(table_name || ':' || privilege_type, ',' ORDER BY table_name, privilege_type)
     FROM information_schema.role_table_grants WHERE grantee = 'nexus_relay'`
));
console.log('GREEN relay-policies', psql(
  `SELECT string_agg(policyname || '@' || tablename || '=' || array_to_string(roles, ','), ' ')
     FROM pg_policies WHERE 'nexus_relay' = ANY(roles)`
));

await relay.$disconnect();
await appBare.$disconnect();
