import { PrismaClient } from '../../../../node_modules/.prisma/reporting-client/index.js';
import { createCrossTenantClient } from '@nexus/service-utils';
import type { ReportingPrisma } from '../prisma.js';

/**
 * The client the three scheduled-report sweeps read their due rows through.
 *
 * "Which schedules are due now" is a question no tenant can answer: a cron worker
 * has no tenant bound and the scoped client refuses, and the application role
 * cannot either, because the policies admit nothing without
 * `app.current_tenant_id`. Read as the application role, the due list came back
 * empty and every emailed subscription quietly stopped arriving while the runner
 * reported healthy.
 *
 * The grant is SELECT on the three schedule tables and nothing else. Each report
 * run and its nextRunAt advance happen inside the schedule's own tenant, on the
 * scoped client. The sweeper never writes.
 */
export async function createReportingSweeper(log: {
  info: (...args: any[]) => void;
  warn?: (...args: any[]) => void;
  error?: (...args: any[]) => void;
}): Promise<ReportingPrisma> {
  const sweeper = await createCrossTenantClient(
    (url: string) => new PrismaClient({ datasources: { db: { url } } }),
    {
      purpose: 'scheduled-report runner finds which schedules are due across every tenant',
      tables: [
        { table: 'ReportSchedule', privileges: ['SELECT'] },
        { table: 'DefinitionReportSchedule', privileges: ['SELECT'] },
        { table: 'BiReportSchedule', privileges: ['SELECT'] },
      ],
      log,
    }
  );
  return sweeper as unknown as ReportingPrisma;
}
