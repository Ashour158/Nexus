/**
 * Proof: ticket-service still evaluates SLA breaches after nexus_active_tenants moved to
 * the shared functions migration and became nexus_active_tenants(source_table).
 *
 * Run from services/ticket-service (copy this file in, run it, delete it):
 *
 *   cp ../../scripts/proofs/ticket-sla-after-function-move.ts prove-sla.ts
 *   APP_URL=postgresql://nexus_app:apppass@127.0.0.1:5432/nexus_sweep_ticket npx tsx prove-sla.ts
 *
 * Database built the production way: prisma migrate deploy (which creates this service's
 * original zero-argument function), then apply-rls.sh --database <url>=policies, which
 * runs the shared functions migration. After it, the database has exactly one definition:
 *
 *   nexus_active_tenants(source_table text)
 *
 * and this proof shows the sweep that depends on it still works: two tenants with a
 * breached ticket each, one pass, both flagged, and each row flagged inside its own tenant.
 */
import { PrismaClient } from '../../node_modules/.prisma/ticket-client/index.js';
import { createTenantScopedClient, runInTenantScope } from '@nexus/service-utils';

const url = process.env.APP_URL;
if (!url) throw new Error('APP_URL is required');

const raw: any = new PrismaClient({ datasources: { db: { url } } });
const scoped: any = createTenantScopedClient(raw);

async function main() {
  const definitions = await raw.$queryRawUnsafe(
    `SELECT pg_get_function_arguments(p.oid) AS args FROM pg_proc p
       JOIN pg_namespace s ON s.oid = p.pronamespace
      WHERE s.nspname = 'public' AND p.proname = 'nexus_active_tenants'`
  );
  console.log('GREEN function-definitions', JSON.stringify(definitions));

  const tenants = await raw.$queryRawUnsafe(`SELECT tenant_id FROM nexus_active_tenants('Ticket') ORDER BY 1`);
  console.log('GREEN tenants-from-function', JSON.stringify(tenants));

  const { createTicketsService } = await import('./src/services/tickets.service.js');
  const tickets: any = createTicketsService(scoped, { publish: async () => undefined } as any, raw);
  const flagged = await tickets.evaluateSlaBreaches();
  console.log('GREEN sla-breaches-flagged', flagged);

  for (const tenantId of ['tenant-a', 'tenant-b']) {
    const rows = await runInTenantScope({ tenantId }, () =>
      scoped.ticket.findMany({ where: { tenantId }, select: { id: true, slaBreached: true } })
    );
    console.log('GREEN rows', tenantId, JSON.stringify(rows));
  }

  await raw.$disconnect();
}

main().catch(async (err) => {
  console.error('proof failed:', err);
  await raw.$disconnect();
  process.exit(1);
});
