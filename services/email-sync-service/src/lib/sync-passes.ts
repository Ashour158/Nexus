import { runWithTenant } from '@nexus/service-utils/request-context';
import { syncMailbox, type MailSyncDeps } from '../services/mail-sync.service.js';
import { pullCalendar } from '../services/calendar.service.js';
import type { EmailSyncPrisma } from '../prisma.js';

type Log = { warn: (...a: any[]) => void; info?: (...a: any[]) => void; error?: (...a: any[]) => void };

/**
 * One pass of the mail poller: which mailboxes are enabled (the sweeper's
 * cross-tenant read, ids only), then each mailbox synced inside its own tenant.
 *
 * Extracted from index.ts so the pass can be driven directly - the proof in
 * scripts/proofs/email-sync-passes.ts runs this exact function, not a copy of it.
 */
export async function runMailSyncPass(
  prisma: EmailSyncPrisma,
  sweep: EmailSyncPrisma,
  deps: {
    mailProviderFor: (conn: any) => any;
    resolveRecord?: any;
    producer?: any;
  },
  log: Log
): Promise<number> {
  const candidates = await (sweep as any).emailConnection.findMany({
    where: { syncEnabled: true },
    select: { id: true, tenantId: true },
    take: 500,
  });
  let synced = 0;
  for (const candidate of candidates) {
    try {
      await runWithTenant(candidate.tenantId, async () => {
        const c = await (prisma as any).emailConnection.findUnique({ where: { id: candidate.id } });
        if (!c) return;
        await syncMailbox(
          {
            prisma: prisma as any,
            provider: deps.mailProviderFor(c),
            log,
            resolveRecord: deps.resolveRecord,
            producer: deps.producer,
          } as MailSyncDeps,
          c
        );
      });
      synced += 1;
    } catch (err: any) {
      log.warn({ err: err?.message, connectionId: candidate.id }, 'poller: mail sync failed');
    }
  }
  return synced;
}

/** One pass of the calendar poller: the same shape, one tenant at a time. */
export async function runCalendarSyncPass(
  prisma: EmailSyncPrisma,
  sweep: EmailSyncPrisma,
  deps: {
    calendarProviderFor: (conn: any) => any;
    resolveRecord?: any;
    resolveActivity?: any;
  },
  log: Log
): Promise<number> {
  const candidates = await (sweep as any).calendarConnection.findMany({
    where: { syncEnabled: true },
    select: { id: true, tenantId: true },
    take: 500,
  });
  const from = new Date(Date.now() - 7 * 86_400_000);
  const to = new Date(Date.now() + 30 * 86_400_000);
  let synced = 0;
  for (const candidate of candidates) {
    try {
      await runWithTenant(candidate.tenantId, async () => {
        const c = await (prisma as any).calendarConnection.findUnique({ where: { id: candidate.id } });
        if (!c) return;
        await pullCalendar(
          prisma as any,
          deps.calendarProviderFor(c),
          c,
          { from, to },
          deps.resolveRecord,
          deps.resolveActivity,
          log
        );
      });
      synced += 1;
    } catch (err: any) {
      log.warn({ err: err?.message, connectionId: candidate.id }, 'poller: calendar sync failed');
    }
  }
  return synced;
}
