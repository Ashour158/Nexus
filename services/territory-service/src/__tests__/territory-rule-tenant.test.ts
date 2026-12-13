import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it } from 'vitest';
import { buildSchema, graphql } from 'graphql';
import { buildContext } from '../graphql/context.js';
import { resolvers } from '../graphql/resolvers.js';

/**
 * The cross-tenant hole in territory-service, held shut by a test.
 *
 * TerritoryRule has no tenantId of its own: it belongs to a Territory, and the tenant extension in
 * prisma.ts skips it (skipModels), so no RLS policy and no injected predicate protect it. Its four
 * resolvers used to query by bare id. On top of that the GraphQL context took `tenantId` from an
 * `x-tenant-id` header without verifying anything, so the header also chose which tenant every
 * OTHER resolver in the service filtered on.
 *
 * Posture of this proof, stated plainly: these are resolver-level tests against an in-memory fake
 * Prisma that interprets the same `where` shape Prisma would send. They prove the predicate is
 * applied and that a foreign id yields no row and no write. They do NOT prove the SQL, and they do
 * not prove Postgres RLS, because no database is involved. The end-to-end equivalent is
 * `territory.test.ts`, which needs TERRITORY_SERVICE_TEST_URL and skips without it.
 */

const SECRET = 'territory-test-secret';
process.env.JWT_SECRET = SECRET;
process.env.AUTH_JWKS_URL = '';

function b64url(input: Buffer | string) {
  return Buffer.from(input).toString('base64url');
}

function signToken(payload: Record<string, unknown>, secret = SECRET) {
  const header = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const body = b64url(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600, ...payload }));
  const sig = createHmac('sha256', secret).update(`${header}.${body}`).digest('base64url');
  return `${header}.${body}.${sig}`;
}

// The service's own SDL, with the federation directives it uses declared so plain graphql-js can
// build it. (buildSubgraphSchema would pull a second copy of graphql into the module graph, and
// graphql refuses to run a schema from a different instance.) Only the field definitions matter
// here: the resolvers under test do not touch a directive.
const FEDERATION = `
directive @key(fields: String!) repeatable on OBJECT | INTERFACE
directive @shareable repeatable on OBJECT | FIELD_DEFINITION
directive @external on OBJECT | FIELD_DEFINITION
`;
const typeDefs =
  FEDERATION +
  readFileSync(new URL('../graphql/schema.graphql', import.meta.url), 'utf-8')
    .split('\n')
    .filter((line) => !line.includes('@link(') && !line.trim().startsWith('extend schema'))
    .join('\n');
const schema = buildSchema(typeDefs);
// graphql-js calls a root value's field function as (args, context, info) — no parent — while the
// resolvers here are written as (parent, args, ctx, info). Adapting the call keeps the real resolver
// bodies under test instead of a copy. Without this the context arrives as `info`, every resolver
// sees no tenant, and every assertion below passes for the wrong reason.
function rootFrom(map: Record<string, unknown>) {
  const out: Record<string, unknown> = {};
  for (const [field, fn] of Object.entries(map)) {
    out[field] = (args: unknown, ctx: unknown, info: unknown) => (fn as any)(null, args, ctx, info);
  }
  return out;
}
const rootValue = { ...rootFrom((resolvers as any).Query), ...rootFrom((resolvers as any).Mutation) };

interface Rule {
  id: string;
  territoryId: string;
  field: string;
  operator: string;
  value: string;
}

const territories = [
  { id: 'terr-A', tenantId: 'tenant-A', name: 'A' },
  { id: 'terr-B', tenantId: 'tenant-B', name: 'B' },
];

let rules: Rule[] = [];
const writes = { update: 0, delete: 0 };

const tenantOfTerritory = (id: string) => territories.find((t) => t.id === id)?.tenantId ?? null;

function matchesRule(rule: Rule, where: any) {
  if (!where) return true;
  if (where.id && rule.id !== where.id) return false;
  const scope = where.territory;
  if (scope?.tenantId !== undefined && tenantOfTerritory(rule.territoryId) !== scope.tenantId) return false;
  return true;
}

const prisma = {
  territory: {
    findMany: async ({ where }: any = {}) =>
      territories.filter((t) => !where?.tenantId || t.tenantId === where.tenantId),
    findFirst: async ({ where }: any = {}) =>
      territories.find(
        (t) => (!where?.id || t.id === where.id) && (!where?.tenantId || t.tenantId === where.tenantId),
      ) ?? null,
  },
  territoryRule: {
    findMany: async ({ where }: any = {}) => rules.filter((r) => matchesRule(r, where)),
    findFirst: async ({ where }: any = {}) => rules.find((r) => matchesRule(r, where)) ?? null,
    // Present because the pre-fix resolvers used it; the red run below depends on that path existing.
    findUnique: async ({ where }: any = {}) => rules.find((r) => r.id === where.id) ?? null,
    create: async ({ data }: any) => {
      const row = { id: `rule-new-${rules.length + 1}`, ...data } as Rule;
      rules.push(row);
      return row;
    },
    update: async ({ where, data }: any) => {
      writes.update += 1;
      const row = rules.find((r) => r.id === where.id)!;
      Object.assign(row, data);
      return row;
    },
    delete: async ({ where }: any) => {
      writes.delete += 1;
      const i = rules.findIndex((r) => r.id === where.id);
      return rules.splice(i, 1)[0];
    },
  },
};

function runAs(tenantId: string | null, source: string, variableValues?: Record<string, unknown>) {
  return graphql({
    schema,
    source,
    rootValue,
    variableValues,
    contextValue: { prisma, tenantId, userId: tenantId === 'tenant-B' ? 'user-B' : 'user-A' },
  });
}

beforeEach(() => {
  rules = [
    { id: 'rule-A', territoryId: 'terr-A', field: 'country', operator: 'eq', value: 'US' },
    { id: 'rule-B', territoryId: 'terr-B', field: 'country', operator: 'eq', value: 'EG' },
  ];
  writes.update = 0;
  writes.delete = 0;
});

const LIST = `{ territoryRules { id value } }`;
const ONE = `query ($id: ID!) { territoryRule(id: $id) { id value } }`;
const UPDATE = `mutation ($id: ID!) { updateTerritoryRule(id: $id, input: { value: "HACKED" }) { id value } }`;
const DELETE = `mutation ($id: ID!) { deleteTerritoryRule(id: $id) }`;

describe('GraphQL context takes the tenant from the verified token only', () => {
  const createContext = buildContext(prisma);

  it('ignores an x-tenant-id header that disagrees with the token', async () => {
    const token = signToken({ sub: 'user-A', tenantId: 'tenant-A' });
    const ctx = await createContext({
      request: new Request('http://x/graphql', {
        headers: { authorization: `Bearer ${token}`, 'x-tenant-id': 'tenant-B' },
      }),
    });
    expect(ctx.tenantId).toBe('tenant-A');
    expect(ctx.userId).toBe('user-A');
  });

  it('yields a null tenant for a token with a bad signature, whatever the header says', async () => {
    const forged = signToken({ sub: 'user-A', tenantId: 'tenant-A' }, 'not-the-secret');
    const ctx = await createContext({
      request: new Request('http://x/graphql', {
        headers: { authorization: `Bearer ${forged}`, 'x-tenant-id': 'tenant-B' },
      }),
    });
    expect(ctx.tenantId).toBeNull();
    expect(ctx.userId).toBeNull();
  });

  it('yields a null tenant for an expired token, whatever the header says', async () => {
    const expired = signToken({ sub: 'user-A', tenantId: 'tenant-A', exp: Math.floor(Date.now() / 1000) - 60 });
    const ctx = await createContext({
      request: new Request('http://x/graphql', {
        headers: { authorization: `Bearer ${expired}`, 'x-tenant-id': 'tenant-B' },
      }),
    });
    expect(ctx.tenantId).toBeNull();
  });

  it('yields a null tenant when there is no token at all', async () => {
    const ctx = await createContext({
      request: new Request('http://x/graphql', { headers: { 'x-tenant-id': 'tenant-B' } }),
    });
    expect(ctx.tenantId).toBeNull();
  });
});

describe('TerritoryRule resolvers scope to the caller tenant', () => {
  it('lists only the caller tenant rules', async () => {
    const result = await runAs('tenant-B', LIST);
    expect(result.errors).toBeUndefined();
    expect((result.data as any).territoryRules.map((r: Rule) => r.id)).toEqual(['rule-B']);
  });

  it('returns null for a rule in another tenant', async () => {
    const result = await runAs('tenant-B', ONE, { id: 'rule-A' });
    expect(result.errors).toBeUndefined();
    expect((result.data as any).territoryRule).toBeNull();
  });

  it('refuses to update a rule in another tenant and writes nothing', async () => {
    const result = await runAs('tenant-B', UPDATE, { id: 'rule-A' });
    expect(result.errors?.[0]?.extensions?.code).toBe('NOT_FOUND');
    expect(writes.update).toBe(0);
    expect(rules.find((r) => r.id === 'rule-A')?.value).toBe('US');
  });

  it('refuses to delete a rule in another tenant and removes nothing', async () => {
    const result = await runAs('tenant-B', DELETE, { id: 'rule-A' });
    expect(result.errors?.[0]?.extensions?.code).toBe('NOT_FOUND');
    expect(writes.delete).toBe(0);
    expect(rules).toHaveLength(2);
  });

  it('still lets the owning tenant do all four', async () => {
    const list = await runAs('tenant-A', LIST);
    expect((list.data as any).territoryRules.map((r: Rule) => r.id)).toEqual(['rule-A']);

    const one = await runAs('tenant-A', ONE, { id: 'rule-A' });
    expect((one.data as any).territoryRule.id).toBe('rule-A');

    const update = await runAs('tenant-A', UPDATE, { id: 'rule-A' });
    expect(update.errors).toBeUndefined();
    expect((update.data as any).updateTerritoryRule.value).toBe('HACKED');

    const del = await runAs('tenant-A', DELETE, { id: 'rule-A' });
    expect(del.errors).toBeUndefined();
    expect((del.data as any).deleteTerritoryRule).toBe(true);
    expect(rules.map((r) => r.id)).toEqual(['rule-B']);
  });

  it('treats a context with no verified tenant as no rows, not all rows', async () => {
    const list = await runAs(null, LIST);
    expect((list.data as any).territoryRules).toEqual([]);
    const one = await runAs(null, ONE, { id: 'rule-A' });
    expect((one.data as any).territoryRule).toBeNull();
    const del = await runAs(null, DELETE, { id: 'rule-A' });
    expect(del.errors?.[0]?.extensions?.code).toBe('NOT_FOUND');
    expect(writes.delete).toBe(0);
  });

  it('refuses to create a rule under another tenant territory', async () => {
    const result = await runAs(
      'tenant-B',
      `mutation { createTerritoryRule(input: { territoryId: "terr-A", field: "x", operator: "eq", value: "y" }) { id } }`,
    );
    expect(result.errors?.[0]?.extensions?.code).toBe('NOT_FOUND');
    expect(rules.map((r) => r.id)).not.toContain('rule-new-3');
  });
});
