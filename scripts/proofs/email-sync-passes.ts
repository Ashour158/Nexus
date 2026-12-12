import { getPrisma } from './src/prisma.js';
import { createEmailSyncSweeper } from './src/lib/tenant-sweep.js';
import { runMailSyncPass } from './src/lib/sync-passes.js';

const prisma = getPrisma();
const sweep = await createEmailSyncSweeper({ info: () => {}, warn: () => {}, error: console.error } as any);

// A provider that lists nothing: the pass still has to reach each mailbox and
// stamp it, which is the write that proves the per-tenant path executed.
const provider = { listMessageIds: async () => [], getMessage: async () => null };
const synced = await runMailSyncPass(prisma, sweep, { mailProviderFor: () => provider }, console as any);
console.log('SYNCED', synced);
process.exit(0);
