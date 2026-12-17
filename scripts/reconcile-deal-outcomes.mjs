/**
 * Deal outcome reconciliation (audit P0).
 *
 * INVARIANT: a deal sitting in a terminal stage (`stage.isWon` / `stage.isLost`)
 * MUST carry the matching canonical outcome — `status` WON/LOST and a non-null
 * `actualCloseDate`. When those drift apart, engines that read different fields
 * disagree about the same record: the funnel (reads stage) reports wins while
 * win/loss (reads status) reports none, performance counts open pipeline as
 * revenue, and commissions never fire because no `deal.won` was ever published.
 *
 * Rows can drift when they are written OUTSIDE the service layer — seed scripts
 * and direct SQL bypass the stage->status reconciliation that
 * `deals.service.ts` now enforces on both write paths.
 *
 * This job finds and repairs that drift. It is SAFE TO RE-RUN: it only touches
 * rows that violate the invariant, and it is a no-op once they are consistent.
 *
 *   node scripts/reconcile-deal-outcomes.mjs --tenant TENANT_ID            # dry-run (default)
 *   node scripts/reconcile-deal-outcomes.mjs --tenant TENANT_ID --apply    # perform the repair
 *
 * Requires CRM_DATABASE_URL (or DATABASE_URL) for the CRM database. Run inside the crm-service
 * container so it uses the same connection string as the app.
 */
import { parseArgs } from 'node:util';
import { PrismaClient } from '../node_modules/.prisma/crm-client/index.js';

const { values } = parseArgs({ options: { tenant: { type: 'string' }, apply: { type: 'boolean' } } });
const tenantId = values.tenant?.trim();
if (!tenantId) throw new Error('Specify one workspace with --tenant TENANT_ID');
const url = process.env.CRM_DATABASE_URL || process.env.DATABASE_URL;
if (!url) throw new Error('Set CRM_DATABASE_URL for the target CRM database');
const APPLY = values.apply === true;
const client = new PrismaClient({ datasources: { db: { url } } });

async function main(prisma) {
  await prisma.$executeRaw`SELECT set_config('app.current_tenant_id', ${tenantId}, true)`;
  const terminalStages = await prisma.stage.findMany({
    where: { tenantId, OR: [{ isWon: true, isLost: false }, { isLost: true, isWon: false }] },
    select: { id: true, name: true, isWon: true, isLost: true, tenantId: true },
  });
  if (terminalStages.length === 0) {
    console.log('No terminal stages defined — nothing to reconcile.');
    return;
  }
  const byId = new Map(terminalStages.map((s) => [s.id, s]));

  // Violations: parked in a terminal stage but not canonically closed.
  const drifted = await prisma.deal.findMany({
    where: {
      tenantId, deletedAt: null,
      stageId: { in: terminalStages.map((s) => s.id) },
      OR: [
        { status: { notIn: ['WON', 'LOST'] } },
        { actualCloseDate: null, status: 'WON', stage: { tenantId, isWon: true } },
        { actualCloseDate: null, status: 'LOST', stage: { tenantId, isLost: true } },
      ],
    },
    select: {
      id: true, name: true, tenantId: true, version: true, stageId: true, status: true,
      actualCloseDate: true, probability: true, forecastCategory: true,
      amount: true, lostReason: true,
    },
  });

  console.log(`${APPLY ? 'APPLY' : 'DRY-RUN'} — terminal stages: ${terminalStages.length}, drifted deals: ${drifted.length}\n`);
  if (drifted.length === 0) {
    console.log('No repairable rows. Conflicting terminal decisions require manual review.');
    return;
  }

  let wonCount = 0;
  let lostCount = 0;

  for (const d of drifted) {
    const stage = byId.get(d.stageId);
    const won = Boolean(stage?.isWon);
    // Close date is unknown for historical drift; use updatedAt-equivalent
    // (now) only when applying, and say so plainly rather than inventing a
    // plausible-looking past date.
    const next = won
      ? { status: 'WON', probability: 100, forecastCategory: 'CLOSED' }
      : { status: 'LOST', probability: 0, forecastCategory: 'OMITTED' };
    won ? wonCount++ : lostCount++;

    console.log(`  ${d.name}`);
    console.log(`     stage      : ${stage?.name} (${won ? 'WON' : 'LOST'})`);
    console.log(`     status     : ${d.status} -> ${next.status}`);
    console.log(`     closeDate  : ${d.actualCloseDate ?? 'null'} -> ${d.actualCloseDate ?? (APPLY ? '<now>' : '<now on apply>')}`);
    console.log(`     probability: ${d.probability} -> ${next.probability}`);
    console.log(`     forecastCat: ${d.forecastCategory} -> ${next.forecastCategory}`);
    console.log(`     amount     : ${d.amount}`);

    if (APPLY) {
      const data = {
        ...next,
        actualCloseDate: d.actualCloseDate ?? new Date(),
        version: { increment: 1 },
      };
      if (!won && !d.lostReason) {
        data.lostReason = 'Reconciled from terminal stage';
        data.closeReason = 'Reconciled from terminal stage';
      }
      // A later sales edit invalidates this run. Roll back the whole batch on conflict.
      await prisma.deal.update({ where: { id: d.id, tenantId, deletedAt: null, status: d.status, stageId: d.stageId, version: d.version,
        stage: { tenantId, isWon: won, isLost: !won } }, data });
    }
  }

  console.log(`\n${APPLY ? 'REPAIRED' : 'WOULD REPAIR'}: ${drifted.length} deals (${wonCount} won, ${lostCount} lost)`);
  if (APPLY) {
    console.log(
      '\nNOTE: this repairs STORED STATE only. Downstream read models (analytics\n' +
      'snapshots, win/loss, commissions) are event-driven and were never sent a\n' +
      'deal.won/deal.lost for these rows. Re-project them, or replay outcome\n' +
      'events, so the read side matches. Verify before trusting revenue numbers.'
    );
  } else {
    console.log('\nRe-run for the same tenant with --apply to perform the repair.');
  }
}

client.$transaction(main, { timeout: 60_000 })
  .catch((e) => { console.error(e); process.exitCode = 1; })
  .finally(() => client.$disconnect());
