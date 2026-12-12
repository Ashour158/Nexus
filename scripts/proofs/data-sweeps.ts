import { getPrisma } from './src/prisma.js';
import { createDataSweeper } from './src/lib/tenant-sweep.js';
import { createRecycleService } from './src/services/recycle.service.js';

const prisma = getPrisma();
const sweep = await createDataSweeper({ info: () => {}, warn: () => {}, error: console.error } as any);

// What the job poller can see: the due list comes from the sweeper.
const due = await (sweep as any).scheduledDataJob.findMany({
  where: { isActive: true, nextRunAt: { lte: new Date() } },
  select: { id: true, tenantId: true },
});
console.log('DUE_JOBS', JSON.stringify(due));

const recycle = createRecycleService(prisma, sweep);
const purged = await recycle.purgeExpired();
console.log('PURGED', JSON.stringify(purged));
process.exit(0);
