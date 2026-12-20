import { microsoftConfig } from '../providers/outlook.provider.js';
import type { FastifyInstance } from 'fastify';
import { ServiceDeps, fail, selfOnly, tenantOf } from './types.js';
import { syncMailbox } from '../services/mail-sync.service.js';
import { pullCalendar } from '../services/calendar.service.js';

export function registerSyncRoutes(app: FastifyInstance, deps: ServiceDeps) {
  const { prisma } = deps;

  app.post('/sync/:userId', async (req, reply) => {
    const { userId } = req.params as { userId: string };
    if (!selfOnly(req, reply, userId)) return reply;
    tenantOf(req);
    const conn = await prisma.emailConnection.findUnique({ where: { userId } });
    if (!conn) return fail(reply, 404, 'NOT_CONNECTED', 'No email connection found. Connect Gmail or Outlook first.');
    if (conn.provider === 'outlook' && !microsoftConfig()) {
      return fail(reply, 503, 'NOT_CONFIGURED', 'Outlook is not configured.');
    }
    try {
      const result = await syncMailbox(
        { prisma, provider: deps.mailProviderFor(conn as any), log: deps.log, resolveRecord: deps.resolveRecord, producer: deps.producer },
        conn as any
      );
      return { success: true, data: result };
    } catch (err: any) {
      deps.log.error({ err: err?.message }, 'mail sync failed');
      return fail(reply, 502, 'SYNC_FAILED', err?.message ?? 'Mail sync failed.');
    }
  });

  // Two-way calendar sync. Body: { from?, to? }. Pull runs provider → CRM.
  app.post('/calendar/sync/:userId', async (req, reply) => {
    const { userId } = req.params as { userId: string };
    const tenantId = tenantOf(req);
    const body = (req.body ?? {}) as { from?: string; to?: string; calendarId?: string };
    const conn = await prisma.calendarConnection.findFirst({
      where: { tenantId, userId, ...(body.calendarId ? { calendarId: body.calendarId } : {}) },
    });
    if (!conn) return fail(reply, 404, 'NOT_CONNECTED', 'No calendar connection found for this user.');
    const from = body.from ? new Date(body.from) : new Date(Date.now() - 7 * 86_400_000);
    const to = body.to ? new Date(body.to) : new Date(Date.now() + 30 * 86_400_000);
    try {
      const result = await pullCalendar(prisma, deps.calendarProviderFor(conn as any), conn as any, { from, to }, deps.resolveRecord, deps.resolveActivity);
      return { success: true, data: result };
    } catch (err: any) {
      deps.log.error({ err: err?.message }, 'calendar sync failed');
      return fail(reply, 502, 'SYNC_FAILED', err?.message ?? 'Calendar sync failed.');
    }
  });
}
