import { PrismaClient } from '../../../../node_modules/.prisma/data-client/index.js';
import { createCrossTenantClient } from '@nexus/service-utils';
import type { DataPrisma } from '../prisma.js';

/**
 * The client the two data-service sweeps read their candidates through.
 *
 * The scheduled-job poller asks which jobs are due, and the retention job asks
 * which recycle-bin rows have expired. Neither question can be answered inside a
 * tenant: a worker has no tenant bound and the scoped client refuses, and the
 * application role cannot either, because the policies admit nothing without
 * `app.current_tenant_id`. Read as the application role both come back empty, so
 * scheduled jobs never run and expired data is never purged, with nothing in the
 * logs.
 *
 * The grant is SELECT on the two tables and nothing else. Every run, every delete
 * and every run-record happens inside the row's own tenant on the application
 * role. The sweeper never writes.
 */
export async function createDataSweeper(log: {
  info: (...args: any[]) => void;
  warn?: (...args: any[]) => void;
  error?: (...args: any[]) => void;
}): Promise<DataPrisma> {
  const sweeper = await createCrossTenantClient(
    (url: string) => new PrismaClient({ datasources: { db: { url } } }),
    {
      purpose: 'scheduled-job and retention sweeps find due jobs and expired rows across every tenant',
      tables: [
        { table: 'ScheduledDataJob', privileges: ['SELECT'] },
        { table: 'RecycleBinItem', privileges: ['SELECT'] },
      ],
      log,
    }
  );
  return sweeper as unknown as DataPrisma;
}
