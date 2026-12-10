/**
 * A policy on a table with row level security off is decoration.
 *
 * This is not hypothetical. The auth email lookup policy shipped in a migration
 * that created the policy and never enabled RLS on "User". The isolation suite
 * reported it only after it was finally allowed to run: the application role,
 * with no email and no tenant bound, read both tenants' users.
 *
 * The first version of this guard asked that question through a Prisma client
 * generated from ticket-service's schema and pointed, by datasource override, at
 * five different databases. Four of those five are a different schema from the
 * one the client was generated for, and when that mismatch reached the engine it
 * panicked and aborted the process: exit 134, no assertion, no test summary, and
 * a check that said "Tests failed" about a run that never finished. A guard that
 * can kill the run instead of failing a test says nothing about the invariant
 * when it is red, and nothing when it is green either.
 *
 * It is a catalog question, so it is asked over a plain pg connection: no data
 * model, nothing to mismatch, and a wrong database is an assertion rather than an
 * abort.
 */

import { describe, expect, it } from 'vitest';
import { Client } from 'pg';

const DATABASES: Array<[string, string | undefined]> = [
  ['nexus_auth', process.env.AUTH_TEST_ISOLATION_DATABASE_URL],
  ['nexus_crm', process.env.NEXUS_TEST_CRM_DATABASE_URL],
  ['nexus_knowledge', process.env.NEXUS_TEST_KNOWLEDGE_DATABASE_URL],
  ['nexus_ticket', process.env.NEXUS_TEST_TICKET_DATABASE_URL],
  ['nexus_isolation', process.env.NEXUS_TEST_ISOLATION_DATABASE_URL],
];

const CONFIGURED = DATABASES.filter(([, url]) => Boolean(url));

const POLICIES_WITHOUT_RLS = `
  SELECT c.relname AS table_name, count(p.policyname)::int AS policies
  FROM pg_class c
  JOIN pg_namespace n ON n.oid = c.relnamespace
  JOIN pg_policies p ON p.schemaname = n.nspname AND p.tablename = c.relname
  WHERE c.relkind = 'r'
    AND n.nspname = 'public'
    AND c.relrowsecurity = false
  GROUP BY c.relname
  ORDER BY c.relname
`;

async function withClient<T>(url: string, fn: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client({ connectionString: url, connectionTimeoutMillis: 10_000 });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end().catch(() => undefined);
  }
}

describe('a policy on a table with RLS off is decoration', () => {
  if (CONFIGURED.length === 0) {
    // eslint-disable-next-line no-console
    console.warn('[policy-guard] skipping: no database configured');
  }

  it.skipIf(CONFIGURED.length === 0)(
    'no table carries a policy while row level security is off',
    async () => {
      const offenders: string[] = [];

      for (const [name, url] of CONFIGURED) {
        const rows = await withClient(url as string, async (client) => {
          const result = await client.query<{ table_name: string; policies: number }>(
            POLICIES_WITHOUT_RLS
          );
          return result.rows;
        });
        for (const row of rows) {
          offenders.push(`${name}.${row.table_name} (${row.policies} policies, RLS off)`);
        }
      }

      expect(offenders).toEqual([]);
    },
    60_000
  );

  it.skipIf(!process.env.AUTH_TEST_ISOLATION_DATABASE_URL)(
    'the auth "User" table has row level security on, not just a policy',
    async () => {
      const rows = await withClient(process.env.AUTH_TEST_ISOLATION_DATABASE_URL as string, async (client) => {
        const result = await client.query<{ rls: boolean; policies: number }>(`
          SELECT c.relrowsecurity AS rls,
                 (SELECT count(*)::int FROM pg_policies p
                   WHERE p.schemaname = 'public' AND p.tablename = 'User') AS policies
          FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = 'public' AND c.relname = 'User'
        `);
        return result.rows;
      });

      expect(rows.length).toBe(1);
      expect(Number(rows[0].policies)).toBeGreaterThan(0);
      expect(rows[0].rls).toBe(true);
    },
    60_000
  );
});
