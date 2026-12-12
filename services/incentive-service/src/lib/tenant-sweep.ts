import { PrismaClient } from '../../../../node_modules/.prisma/incentive-client/index.js';
import { createCrossTenantClient } from '@nexus/service-utils';
import type { IncentivePrisma } from '../prisma.js';

/**
 * The client the leaderboard worker reads its active contests through.
 *
 * "Which contests are running, in any tenant" is a question no tenant can answer:
 * the worker has no tenant bound, so the scoped client refuses, and the
 * application role reads nothing either, because the policies admit nothing
 * without `app.current_tenant_id`. Read as the application role the scan comes
 * back empty, the tick returns zero, and every leaderboard silently stops
 * updating while the service reports healthy.
 *
 * The grant is SELECT on "Contest" and nothing else. Each leaderboard recompute
 * happens inside the row's own tenant, on the scoped client. The sweeper never
 * writes.
 */
export async function createIncentiveSweeper(log: {
  info: (...args: any[]) => void;
  warn?: (...args: any[]) => void;
  error?: (...args: any[]) => void;
}): Promise<IncentivePrisma> {
  const sweeper = await createCrossTenantClient(
    (url: string) => new PrismaClient({ datasources: { db: { url } } }),
    {
      purpose: 'leaderboard worker finds active contests across every tenant',
      tables: [{ table: 'Contest', privileges: ['SELECT'] }],
      log,
    }
  );
  return sweeper as unknown as IncentivePrisma;
}
