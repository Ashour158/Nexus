import { PrismaClient } from '../../../../node_modules/.prisma/email-sync-client/index.js';
import { createCrossTenantClient } from '@nexus/service-utils';
import type { EmailSyncPrisma } from '../prisma.js';

/**
 * The client the two sync pollers read their connection list through.
 *
 * "Which mailboxes are enabled for sync" is a question no tenant can answer: the
 * poller has no tenant bound and the scoped client refuses, and the application
 * role cannot either, because the policies admit nothing without
 * `app.current_tenant_id`. Read as the application role the list came back empty,
 * so no mailbox was ever synced and nothing was logged.
 *
 * The grant is SELECT on the two connection tables and nothing else. Each mailbox
 * and calendar is then synced inside its own tenant, on the scoped client, where
 * the connection row and its encrypted tokens are visible. The sweeper never
 * reads a token column and never writes.
 */
export async function createEmailSyncSweeper(log: {
  info: (...args: any[]) => void;
  warn?: (...args: any[]) => void;
  error?: (...args: any[]) => void;
}): Promise<EmailSyncPrisma> {
  const sweeper = await createCrossTenantClient(
    (url: string) => new PrismaClient({ datasources: { db: { url } } }),
    {
      purpose: 'mail and calendar sync pollers find which mailboxes are enabled across every tenant',
      tables: [
        { table: 'EmailConnection', privileges: ['SELECT'] },
        { table: 'CalendarConnection', privileges: ['SELECT'] },
      ],
      log,
    }
  );
  return sweeper as unknown as EmailSyncPrisma;
}
