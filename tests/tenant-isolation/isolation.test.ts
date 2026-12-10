/**
 * Tenant isolation on a real database, in both directions, with a negative
 * control that fails if the plumbing is removed.
 *
 * WHAT IS PROVEN
 *   1. NEGATIVE CONTROL: a client connected as the non-owner application role,
 *      with no tenant bound, sees nothing and cannot write. This is the state
 *      the product is in today: policies installed, no tenant setting, so every
 *      read is empty and every write is rejected. If someone removes the
 *      plumbing, this is the behaviour they get, and the assertions below fail.
 *   2. With a tenant bound through `runInTenantScope` + `createTenantScopedClient`,
 *      tenant A sees its own row and only its own row.
 *   3. Tenant A cannot read tenant B's row by id.
 *   4. Tenant A cannot write a row stamped tenant B: Postgres rejects it.
 *   5. The scoped client refuses to run at all with no tenant in scope.
 *   6. The fixture builds the policy shape that ships: the tenant half alone, no
 *      cross-tenant flag in the predicate. This is what stops the suite drifting
 *      back to a mechanism the repository has deleted.
 *
 * The policy is created here with the same expression the platform migration
 * uses, so this suite does not depend on any service's schema. It used to be
 * created with `nexus_cross_tenant() OR` in front, because the platform migration
 * created it that way; both are gone now (20261211180000), and the first test
 * below fails if this fixture goes back.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { PrismaClient } from '../../node_modules/.prisma/ticket-client/index.js';
import {
  createTenantScopedClient,
  runInTenantScope,
} from '../../packages/service-utils/src/tenant-scope.js';

const DB_URL = process.env.NEXUS_TEST_ISOLATION_DATABASE_URL ?? '';
const APP_URL = process.env.NEXUS_TEST_ISOLATION_APP_DATABASE_URL ?? '';
const APP_ROLE = 'nexus_isolation_probe';
const APP_PASSWORD = process.env.NEXUS_TEST_ISOLATION_APP_PASSWORD ?? 'probe-password';

function describeWithDb(name: string, url: string, fn: () => void): void {
  if (url) {
    describe(name, fn);
    return;
  }
  // eslint-disable-next-line no-console
  console.warn(`[tenant-isolation] skipping "${name}": no database configured`);
  describe.skip(name, fn);
}

describeWithDb('tenant isolation with the scoped client', DB_URL, () => {
  let owner: PrismaClient;
  let app: PrismaClient;

  beforeAll(async () => {
    owner = new PrismaClient({ datasources: { db: { url: DB_URL } }, log: ['error'] });

    // A table with a tenantId column and the platform policy expression.
    await owner.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS "TenantProbe" (
        id text PRIMARY KEY,
        "tenantId" text NOT NULL,
        label text
      )
    `);
    await owner.$executeRawUnsafe(`
      CREATE OR REPLACE FUNCTION nexus_current_tenant() RETURNS text
      LANGUAGE sql STABLE AS $$ SELECT NULLIF(current_setting('app.current_tenant_id', true), '') $$
    `);
    await owner.$executeRawUnsafe('ALTER TABLE "TenantProbe" ENABLE ROW LEVEL SECURITY');
    await owner.$executeRawUnsafe('DROP POLICY IF EXISTS tenant_isolation ON "TenantProbe"');
    // The shipped expression: the tenant half alone. A policy that also read a
    // session flag would let the code that sets the flag see every tenant, which
    // is the escape hatch this repository removed.
    await owner.$executeRawUnsafe(
      'CREATE POLICY tenant_isolation ON "TenantProbe" ' +
        'USING ("tenantId" = nexus_current_tenant()) ' +
        'WITH CHECK ("tenantId" = nexus_current_tenant())'
    );

    // The non-owner role the services are configured to use in production.
    await owner.$executeRawUnsafe(`
      DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${APP_ROLE}') THEN
          CREATE ROLE ${APP_ROLE} LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOINHERIT;
        END IF;
      END $$
    `);
    // The services authenticate as this role over TCP, so it needs a password.
    await owner.$executeRawUnsafe(`ALTER ROLE ${APP_ROLE} PASSWORD '${APP_PASSWORD}'`);
    await owner.$executeRawUnsafe(`GRANT USAGE ON SCHEMA public TO ${APP_ROLE}`);
    await owner.$executeRawUnsafe(`GRANT SELECT, INSERT, UPDATE, DELETE ON "TenantProbe" TO ${APP_ROLE}`);

    app = new PrismaClient({
      datasources: { db: { url: APP_URL || DB_URL } },
      log: ['error'],
    });
  });

  afterAll(async () => {
    await app?.$disconnect();
    await owner?.$disconnect();
  });

  beforeEach(async () => {
    // Seed as the owner, who is not subject to the policies.
    await owner.$executeRawUnsafe('DELETE FROM "TenantProbe"');
    await owner.$executeRawUnsafe(
      `INSERT INTO "TenantProbe" (id, "tenantId", label) VALUES
         ('a-1', 'tenant-a', 'A row'), ('b-1', 'tenant-b', 'B row')`
    );
  });

  it('builds the shipped policy shape: the tenant half, with no cross-tenant flag', async () => {
    // Read from the catalog rather than from the string above, so this fails if
    // the fixture is ever edited back to the disjunct or replaced by something
    // that widens the predicate.
    const rows = await owner.$queryRawUnsafe<Array<{ def: string }>>(
      `SELECT coalesce(qual, '') || ' ' || coalesce(with_check, '') AS def
         FROM pg_policies
        WHERE schemaname = 'public' AND tablename = 'TenantProbe' AND policyname = 'tenant_isolation'`
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].def).not.toMatch(/cross_tenant/);
    expect(rows[0].def).toMatch(/tenantId/);
  });

  it('NEGATIVE CONTROL: the app role with no tenant bound sees nothing and writes nothing', async () => {
    const rows = await app.$queryRawUnsafe('SELECT id FROM "TenantProbe"');
    expect(rows).toEqual([]);

    await expect(
      app.$executeRawUnsafe(`INSERT INTO "TenantProbe" (id, "tenantId") VALUES ('a-2', 'tenant-a')`)
    ).rejects.toThrow(/row-level security/i);
  });

  it('shows tenant A its own row, and only its own row', async () => {
    const scoped = createTenantScopedClient(app);
    const rows = await runInTenantScope({ tenantId: 'tenant-a' }, () =>
      scoped.$queryRawUnsafe('SELECT id, "tenantId" FROM "TenantProbe" ORDER BY id')
    );
    expect(rows).toEqual([{ id: 'a-1', tenantId: 'tenant-a' }]);
  });

  it("cannot read another tenant's row by id", async () => {
    const scoped = createTenantScopedClient(app);
    const rows = await runInTenantScope({ tenantId: 'tenant-a' }, () =>
      scoped.$queryRawUnsafe(`SELECT id FROM "TenantProbe" WHERE id = 'b-1'`)
    );
    expect(rows).toEqual([]);
  });

  it("cannot write a row stamped with another tenant's id", async () => {
    const scoped = createTenantScopedClient(app);
    await expect(
      runInTenantScope({ tenantId: 'tenant-a' }, () =>
        scoped.$executeRawUnsafe(`INSERT INTO "TenantProbe" (id, "tenantId") VALUES ('forged', 'tenant-b')`)
      )
    ).rejects.toThrow(/row-level security/i);

    // And the write that belongs to the session's tenant still works.
    await runInTenantScope({ tenantId: 'tenant-a' }, () =>
      scoped.$executeRawUnsafe(`INSERT INTO "TenantProbe" (id, "tenantId") VALUES ('a-3', 'tenant-a')`)
    );
    const mine = await owner.$queryRawUnsafe<Array<{ id: string }>>(
      `SELECT id FROM "TenantProbe" WHERE "tenantId" = 'tenant-a' ORDER BY id`
    );
    expect(mine.map((r) => r.id)).toEqual(['a-1', 'a-3']);
  });

  it('refuses to query at all with no tenant in scope', async () => {
    const scoped = createTenantScopedClient(app);
    await expect(scoped.$queryRawUnsafe('SELECT id FROM "TenantProbe"')).rejects.toThrow(
      /no tenant in scope/i
    );
  });
});
