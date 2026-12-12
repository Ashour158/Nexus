import { getPrisma } from './src/prisma.js';
import { createReportingSweeper } from './src/lib/tenant-sweep.js';
import { runDueSchedules } from './src/lib/schedule-runner.js';

// The runner delivers by email and renders through other services; both are HTTP.
// Stubbed so the proof is about the sweep and the tenant binding, not the network.
(globalThis as any).fetch = async (url: any) => {
  console.log('HTTP', String(url).slice(0, 60));
  return { ok: true, status: 200, json: async () => ({ data: [] }), text: async () => '{}' } as any;
};

const prisma = getPrisma();
const sweep = await createReportingSweeper({ info: () => {}, warn: () => {}, error: console.error } as any);
// What the sweeper sees is what the runner can act on: two due schedules, one per
// tenant. The application role with no tenant bound sees none of them.
const seen = await (sweep as any).reportSchedule.findMany({
  where: { isActive: true, nextRunAt: { lte: new Date() } },
  select: { id: true, tenantId: true },
});
console.log('SWEEP_SEES', JSON.stringify(seen));
const res = await runDueSchedules(prisma, sweep);
console.log('DUE', JSON.stringify(res));
process.exit(0);
