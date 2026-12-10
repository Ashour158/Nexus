/**
 * A policy on a table with row level security off is decoration.
 *
 * This is not a hypothetical. The auth email lookup policy shipped in a
 * migration that created the policy and never enabled RLS on "User". The
 * isolation suite reported it only after it was finally allowed to run: the
 * application role, with no email and no tenant bound, read both tenants'
 * users. Nothing in the catalog distinguished that database from one where the
 * boundary was real, because a policy that exists and is never consulted looks
 * exactly like a policy that is.
 *
 * So this asserts the invariant directly, over the catalog, with no fixtures:
 * in every database the job gives us, there must be no table that carries a
 * policy while relrowsecurity is false.
 *
 * It runs against each database whose URL the environment provides, and skips
 * a database it was not given rather than pretending it checked it.
 */

import { describe, expect, it } from 'vitest';
import { PrismaClient } from '../../node_modules/.prisma/ticket-client/index.js';

const DATABASES: Array<[string, string | undefined]> = [
  ['nexus_auth', process.env.AUTH_TEST_ISOLATION_DATABASE_URL],
  ['nexus_crm', process.env.NEXUS_TEST_CRM_DATABASE_URL],
  ['nexus_knowledge', process.env.NEXUS_TEST_KNOWLEDGE_DATABASE_URL],
  ['nexus_ticket', process.env.NEXUS_TEST_TICKET_DATABASE_URL],
  ['nexus_isolation', process.env.NEXUS_TEST_ISOLATION_DATABASE_URL],
];

const CONFIGURED = DATABASES.filter(([, url]) => Boolean(url));

const POLICIES_WITHOUT_RLS = `
  SELECT c.relname AS table_name, count(p.policyname) AS policies
  FROM pg_class c
  JOIN pg_namespace n ON n.oid = c.relnamespace
  JOIN pg_policies p ON p.schemaname = n.nspname AND p.tablename = c.relname
  WHERE c.relkind = 'r'
    AND n.nspname = 'public'
    AND c.relrowsecurity = false
  GROUP BY c.relname
  ORDER BY c.relname
`;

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
        const client = new PrismaClient({ datasources: { db: { url: url as string } }, log: ['error'] });
        try {
          const rows = (await client.$queryRawUnsafe(POLICIES_WITHOUT_RLS)) as Array<{
            table_name: string;
            policies: bigint | number;
          }>;
          for (const row of rows) {
            offenders.push(`${name}.${row.table_name} (${row.policies} policies, RLS off)`);
          }
        } finally {
          await client.$disconnect();
        }
      }

      expect(offenders).toEqual([]);
    },
    60_000
  );

  it.skipIf(!process.env.AUTH_TEST_ISOLATION_DATABASE_URL)(
    'the auth "User" table has row level security on, not just a policy',
    async () => {
      const client = new PrismaClient({
        datasources: { db: { url: process.env.AUTH_TEST_ISOLATION_DATABASE_URL as string } },
        log: ['error'],
      });
      try {
        const rows = (await client.$queryRawUnsafe(
          `SELECT c.relrowsecurity AS rls,
                  (SELECT count(*) FROM pg_policies p
                    WHERE p.schemaname = 'public' AND p.tablename = 'User') AS policies
             FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
            WHERE n.nspname = 'public' AND c.relname = 'User'`
        )) as Array<{ rls: boolean; policies: bigint | number }>;

        expect(rows.length).toBe(1);
        expect(Number(rows[0].policies)).toBeGreaterThan(0);
        expect(rows[0].rls).toBe(true);
      } finally {
        await client.$disconnect();
      }
    },
    60_000
  );
});
