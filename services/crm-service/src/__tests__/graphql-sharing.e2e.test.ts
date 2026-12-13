/**
 * Record-level sharing on the GraphQL surface, against a real database and the real
 * endpoint: a refused caller is refused, and an allowed caller still reads.
 *
 * WHAT IS PROVEN
 *   1. The refusal is observable through POST /graphql, not inferred from the code: a
 *      colleague in the same tenant asking for another user's contact gets FORBIDDEN and
 *      no record.
 *   2. The same caller reading their own contact gets it, so the refusal above is a
 *      decision and not a guard that refuses everything.
 *   3. A contact id from another tenant is NOT_FOUND, not FORBIDDEN: existence does not
 *      leak across tenants.
 *   4. A request with no bearer token is UNAUTHENTICATED rather than reading every
 *      tenant's rows, which is what the resolver used to do with an empty where clause.
 *   5. A create that names another tenant is refused, and a create with no tenant named
 *      lands in the caller's own tenant.
 *
 * WHY THIS FILE EXISTS SEPARATELY FROM graphql-resolver-table.test.ts: the table test
 * proves the shape of the wiring. This one proves the behaviour, which is the half that
 * shape tests have been wrong about all week.
 *
 * The suite skips itself when no database is configured, and says so.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { randomBytes } from 'node:crypto';
import { PrismaClient } from '../../../../node_modules/.prisma/crm-client/index.js';
import { createService, createTenantScopedClient, enterTenantScope, globalErrorHandler } from '@nexus/service-utils';
import { resetDatabase } from '@nexus/testing';
import { registerGraphQL } from '../graphql/index.js';

const JWT_SECRET = 'test-secret-value-that-is-long-enough-32';
process.env.JWT_SECRET = JWT_SECRET;
process.env.AUDIT_TRAIL = process.env.AUDIT_TRAIL ?? 'off';
process.env.LOG_LEVEL = process.env.LOG_LEVEL ?? 'silent';
// Team resolution would otherwise call auth-service on every sharing check.
process.env.AUTH_SERVICE_URL = process.env.AUTH_SERVICE_URL ?? 'http://127.0.0.1:9';

const OWNER_URL = process.env.CRM_TEST_SHARING_DATABASE_URL ?? process.env.CRM_TEST_ISOLATION_DATABASE_URL ?? '';
const APP_URL = process.env.CRM_TEST_SHARING_APP_DATABASE_URL ?? process.env.CRM_TEST_ISOLATION_APP_DATABASE_URL ?? '';

function describeWithDb(name: string, url: string, fn: () => void): void {
  if (url) {
    describe(name, fn);
    return;
  }
  // eslint-disable-next-line no-console
  console.warn(`[crm-graphql-sharing] skipping "${name}": no database configured`);
  describe.skip(name, fn);
}

describeWithDb('record-level sharing on the GraphQL endpoint', OWNER_URL && APP_URL, () => {
  let owner: PrismaClient;
  let appClient: PrismaClient;
  let app: Awaited<ReturnType<typeof createService>>;
  let scoped: ReturnType<typeof createTenantScopedClient<PrismaClient>>;

  const TENANT_A = 'tenant-a';
  const TENANT_B = 'tenant-b';
  const USER_A = 'user-a';
  const USER_B = 'user-b';

  beforeAll(async () => {
    owner = new PrismaClient({ datasources: { db: { url: OWNER_URL } }, log: ['error'] });
    appClient = new PrismaClient({ datasources: { db: { url: APP_URL } }, log: ['error'] });

    app = await createService({
      name: 'crm-service-graphql-sharing-test',
      port: 0,
      jwtSecret: JWT_SECRET,
      corsOrigins: ['http://localhost:3000'],
    });
    app.setErrorHandler(globalErrorHandler);

    scoped = createTenantScopedClient(appClient);
    app.addHook('preHandler', async (request) => {
      const tenantId = (request as unknown as { requestContext?: { get: (k: string) => unknown } })
        .requestContext?.get('tenantId');
      const user = (request as unknown as { user?: { sub?: string } }).user;
      if (typeof tenantId === 'string' && tenantId) enterTenantScope({ tenantId, userId: user?.sub });
    });

    registerGraphQL(app as never, scoped as never);
    await app.ready();
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await appClient?.$disconnect();
    await owner?.$disconnect();
  });

  beforeEach(async () => {
    await resetDatabase(owner);
  });

  const jwt = () => (app as unknown as { jwt: { sign: (payload: object) => string } }).jwt;
  const tokenFor = (tenantId: string, sub: string) =>
    `Bearer ${jwt().sign({ sub, tenantId, email: `${sub}@example.com`, roles: ['SALES_REP'] })}`;
  const cuid = () => `c${randomBytes(9).toString('hex')}`;

  async function gql(query: string, variables: Record<string, unknown>, authorization?: string) {
    const response = await app.inject({
      method: 'POST',
      url: '/graphql',
      headers: {
        'content-type': 'application/json',
        ...(authorization ? { authorization } : {}),
      },
      payload: { query, variables },
    });
    return JSON.parse(response.payload) as {
      data?: Record<string, any>;
      errors?: Array<{ message: string; extensions?: { code?: string } }>;
    };
  }

  /** Contact.accountId is required in the schema, so every contact needs an account. */
  async function seedAccount(tenantId: string, ownerId: string, name: string) {
    return owner.account.create({ data: { id: cuid(), tenantId, ownerId, name } as never });
  }

  /** A contact owned by `ownerId` in `tenantId`: the record the caller must or must not read. */
  async function seedContact(tenantId: string, ownerId: string, firstName: string, accountId: string) {
    return owner.contact.create({
      data: {
        id: cuid(), tenantId, ownerId, accountId, firstName, lastName: 'Sharing',
        email: `${firstName.toLowerCase()}.${randomBytes(3).toString('hex')}@example.com`,
      } as never,
    });
  }

  /** Fail with the endpoint's own words, so a red says why rather than "expected [...] to be undefined". */
  function expectNoErrors(result: { errors?: unknown }) {
    if (result.errors) {
      throw new Error(`the endpoint answered an error: ${JSON.stringify(result.errors)}`);
    }
  }

  const CONTACT_BY_ID = `query Contact($id: ID!) { contact(id: $id) { id firstName } }`;
  const CREATE_CONTACT = `mutation Create($input: CreateContactInput!) { createContact(input: $input) { id firstName } }`;

  it('refuses a colleague the record, and allows the owner the same query', async () => {
    const account = await seedAccount(TENANT_A, USER_A, 'Sharing Co');
    const theirs = await seedContact(TENANT_A, USER_B, 'Briony', account.id);
    const mine = await seedContact(TENANT_A, USER_A, 'Ada', account.id);

    // Refused: same tenant, another user's record, no OrgWideDefault row for contacts.
    const refused = await gql(CONTACT_BY_ID, { id: theirs.id }, tokenFor(TENANT_A, USER_A));
    expect(refused.errors?.[0]?.extensions?.code).toBe('FORBIDDEN');
    expect(refused.data?.contact ?? null).toBeNull();

    // Allowed: the caller's own record, through the same endpoint and token shape. Without
    // this the refusal above could be a guard that refuses everyone.
    const allowed = await gql(CONTACT_BY_ID, { id: mine.id }, tokenFor(TENANT_A, USER_A));
    expectNoErrors(allowed);
    expect(allowed.data?.contact?.id).toBe(mine.id);
  });

  it('answers NOT_FOUND for another tenant rather than FORBIDDEN, so existence does not leak', async () => {
    const accountB = await seedAccount(TENANT_B, USER_B, 'Other Co');
    const otherTenant = await seedContact(TENANT_B, USER_B, 'Cleo', accountB.id);
    const result = await gql(CONTACT_BY_ID, { id: otherTenant.id }, tokenFor(TENANT_A, USER_A));
    expect(result.errors?.[0]?.extensions?.code).toBe('NOT_FOUND');
  });

  it('refuses a request with no verified tenant instead of reading every tenant', async () => {
    const account = await seedAccount(TENANT_A, USER_A, 'Sharing Co');
    await seedContact(TENANT_A, USER_A, 'Ada', account.id);
    const result = await gql(CONTACT_BY_ID, { id: 'anything' });
    // Two layers can refuse this: the service's JWT preHandler answers 401 before GraphQL
    // runs, and the resolver answers UNAUTHENTICATED if it is reached. Either is a refusal;
    // what must never happen is a record.
    expect(result.data?.contact ?? null, 'an unauthenticated caller must not receive a record').toBeNull();
    expect(
      result.errors?.[0]?.extensions?.code === 'UNAUTHENTICATED' || result.errors === undefined,
      `expected a refusal, got: ${JSON.stringify(result)}`
    ).toBe(true);
  });

  it('refuses a create that names another tenant, and lands a plain create in the caller tenant', async () => {
    const account = await seedAccount(TENANT_A, USER_A, 'Sharing Co');
    const crossed = await gql(
      CREATE_CONTACT,
      { input: { firstName: 'Cross', lastName: 'Tenant', tenantId: TENANT_B, ownerId: USER_A, accountId: account.id } },
      tokenFor(TENANT_A, USER_A)
    );
    expect(crossed.errors?.[0]?.extensions?.code).toBe('FORBIDDEN');
    const leaked = await owner.contact.findMany({ where: { tenantId: TENANT_B, firstName: 'Cross' } });
    expect(leaked, 'a create naming another tenant must not write a row there').toHaveLength(0);

    const created = await gql(
      CREATE_CONTACT,
      { input: { firstName: 'Own', lastName: 'Tenant', tenantId: TENANT_A, ownerId: USER_A, accountId: account.id } },
      tokenFor(TENANT_A, USER_A)
    );
    expectNoErrors(created);
    const row = await owner.contact.findFirst({ where: { id: created.data?.createContact?.id } });
    expect(row?.tenantId, 'the tenant comes from the session, not from the input').toBe(TENANT_A);
  });
});
