/**
 * Post-condition guard for the SLA breach sweep: the sweep must actually READ
 * rows and actually WRITE them, across tenants, or this fails.
 *
 * Why this exists. A cross-tenant sweep that reads nothing returns 0, logs
 * nothing and looks exactly like a clean run. That is what the poller does on
 * main today: `evaluateSlaBreaches` reads through the raw client with no tenant
 * bound, the policy body is `"tenantId" = nexus_current_tenant()`, the session
 * tenant is NULL, and the scan matches nothing. Nothing errors. The sweep is
 * simply inert, and every gate in the repo passes.
 *
 * So this test does not assert "the sweep ran without throwing". It seeds two
 * tenants' overdue tickets as the owner, runs the sweep through the same
 * entrypoint the poller calls, and asserts three separate things:
 *
 *   1. the sweep reports 2 flagged, not 0 - it read the rows;
 *   2. both rows are flagged when read back through the owner - it wrote them;
 *   3. a client bound to one tenant sees exactly 1 of those rows - so the 2 in
 *      (1) cannot be a blind count, and a "fix" that binds a single tenant is
 *      caught here as 1 instead of 2.
 *
 * It is deliberately written against `evaluateSlaBreaches()` and not against the
 * internals of any particular fix, so it holds whether the sweep ends up reading
 * through a SECURITY DEFINER function, a role-bound policy or a per-row bind.
 * On main before the fix it fails at (1) with 0, which is the point of it.
 *
 * HOW THE SWEEP IS CROSS-TENANT, and the sentence to keep in mind before changing
 * anything here: the ONLY cross-tenant step is the enumeration, a single call to
 * nexus_active_tenants() that returns tenant ids and nothing else. Everything
 * after it - the candidate read, the claim, the ticketEvent write - runs inside
 * one tenant's scope, one tenant per transaction. So a test must not hand the
 * sweep a client with no tenant bound and expect it to read rows: that is the
 * fail-closed refusal working, not a bug. It must drive the same entrypoint the
 * poller drives, which is what this file does, and the sweep binds each tenant
 * itself.
 *
 * That distinction is also why reaching for a sweeper client here would be the
 * wrong move: a sweeper exists to read rows across tenants, and this sweep reads
 * exactly one tenant's rows at a time.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createTenantScopedClient, runInTenantScope } from '@nexus/service-utils';
import { PrismaClient } from '../../../../node_modules/.prisma/ticket-client/index.js';
import { createTicketsService } from '../services/tickets.service.js';

const OWNER_URL = process.env.NEXUS_TEST_ISOLATION_DATABASE_URL ?? '';
const APP_URL = process.env.NEXUS_TEST_ISOLATION_APP_DATABASE_URL ?? '';

const TENANT_A = 'sla-postcondition-a';
const TENANT_B = 'sla-postcondition-b';
const TENANTS = [TENANT_A, TENANT_B];

/** The producer the sweep emits through. Nothing here depends on delivery. */
const producer = {
  publish: async () => ({ ok: true }),
  connect: async () => {},
  disconnect: async () => {},
};

function describeWithDb(name: string, enabled: unknown, fn: () => void): void {
  if (enabled) {
    describe(name, fn);
    return;
  }
  // eslint-disable-next-line no-console
  console.warn(`[sla-sweep-postcondition] skipping "${name}": no database configured`);
  describe.skip(name, fn);
}

describeWithDb('SLA sweep post-condition', OWNER_URL && APP_URL, () => {
  let owner: PrismaClient;
  let rawApp: PrismaClient;
  // Deliberately the production shape: the app-role client wrapped in the
  // tenant-scoped client, and nothing else. The wrapper refuses a query with no
  // tenant in scope, which is a failure mode this guard has to be able to see - a
  // bare client would hide it, and the sweep would then look correct in test and
  // throw in production.
  let scoped: any;

  beforeAll(() => {
    process.env.AUDIT_TRAIL = 'off';
    process.env.LOG_LEVEL = 'silent';
    owner = new PrismaClient({ datasources: { db: { url: OWNER_URL } }, log: ['error'] });
    rawApp = new PrismaClient({ datasources: { db: { url: APP_URL } }, log: ['error'] });
    scoped = createTenantScopedClient(rawApp as unknown as Record<string, unknown>);
  });

  afterAll(async () => {
    await clearSeed();
    await owner.$disconnect();
    await rawApp.$disconnect();
  });

  async function clearSeed(): Promise<void> {
    await owner.ticketEvent.deleteMany({ where: { tenantId: { in: TENANTS } } });
    await owner.ticket.deleteMany({ where: { tenantId: { in: TENANTS } } });
  }

  /** One overdue ticket per tenant, written by the owner: the shape of live data. */
  async function seedOverdue(): Promise<void> {
    const dueAt = new Date(Date.now() - 60 * 60 * 1000);
    for (const [index, tenantId] of TENANTS.entries()) {
      await owner.ticket.create({
        data: {
          tenantId,
          number: `SLA-POST-${index}-${Date.now()}`,
          subject: `overdue ticket for ${tenantId}`,
          firstResponseDueAt: dueAt,
          resolutionDueAt: new Date(Date.now() + 60 * 60 * 1000),
        },
      });
    }
  }

  beforeEach(clearSeed);

  it('reads rows and writes rows: both tenants are flagged, not a silent zero', async () => {
    await seedOverdue();
    const tickets = createTicketsService(scoped as never, producer as never, rawApp as never);

    const flagged = await tickets.evaluateSlaBreaches();

    expect(
      flagged,
      'the sweep flagged 0 tickets: it read no rows. That is the silent zero this guard exists to catch - ' +
        'a cross-tenant read with no tenant bound matches nothing under the policy, and reports success.'
    ).toBe(2);

    const rows = await owner.ticket.findMany({
      where: { tenantId: { in: TENANTS } },
      select: { tenantId: true, slaBreached: true },
    });
    expect(rows, 'the seeded rows are gone, so the assertion above proved nothing').toHaveLength(2);
    for (const row of rows) {
      expect(row.slaBreached, `tenant ${row.tenantId} was counted but its row was never updated`).toBe(true);
    }
  });

  it('does not over-reach: a tenant whose ticket is not overdue is left untouched', async () => {
    await seedOverdue();
    // A second tenant with a ticket that is due in the FUTURE: any write to it is
    // a sweep that reached outside the rows it was supposed to touch.
    await owner.ticket.create({
      data: {
        tenantId: TENANT_B + '-future',
        number: `SLA-POST-FUTURE-${Date.now()}`,
        subject: 'not overdue',
        firstResponseDueAt: new Date(Date.now() + 60 * 60 * 1000),
        resolutionDueAt: new Date(Date.now() + 60 * 60 * 1000),
      },
    });
    try {
      const tickets = createTicketsService(scoped as never, producer as never, rawApp as never);
      const flagged = await tickets.evaluateSlaBreaches();
      expect(flagged, 'the sweep must flag the two overdue rows and only those').toBe(2);
      const untouched = await owner.ticket.findFirst({
        where: { tenantId: TENANT_B + '-future' },
        select: { slaBreached: true, firstResponseBreached: true, resolutionBreached: true },
      });
      expect(untouched?.slaBreached, 'a ticket that is not overdue was marked breached').toBe(false);
      expect(untouched?.firstResponseBreached, 'a ticket that is not overdue was marked breached').toBe(false);
    } finally {
      await owner.ticket.deleteMany({ where: { tenantId: TENANT_B + '-future' } });
    }
  });

  it('control: one tenant at a time sees exactly one of those rows, so 2 is not a blind count', async () => {
    await seedOverdue();
    // One binding, as the sweep sets it: the scoped client issues the RLS setting
    // for the connection, and the policy does the rest.
    const seen = await runInTenantScope({ tenantId: TENANT_A }, () =>
      scoped.ticket.count({ where: { deletedAt: null, slaBreached: false } })
    );
    expect(
      seen,
      'a client bound to one tenant must see exactly its own overdue row; anything else means this harness ' +
        'cannot tell 1 from 2 and the count in the first test means nothing'
    ).toBe(1);
  });

  it('is idempotent: a second pass over the same rows flags nothing new', async () => {
    await seedOverdue();
    const tickets = createTicketsService(scoped as never, producer as never, rawApp as never);
    const first = await tickets.evaluateSlaBreaches();
    const second = await tickets.evaluateSlaBreaches();
    expect(first).toBe(2);
    expect(second, 'the sweep re-flagged rows it had already claimed').toBe(0);
  });
});
