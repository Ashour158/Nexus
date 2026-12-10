import type { FastifyInstance } from 'fastify';
import { ServiceDeps, fail, tenantOf } from './types.js';

/** Mailbox and calendar connection status for the settings screen. */
export function registerConnectionRoutes(app: FastifyInstance, deps: ServiceDeps) {
  const { prisma } = deps;

  app.get('/connection/:userId', async (req) => {
    const { userId } = req.params as { userId: string };
    const conn = await prisma.emailConnection.findUnique({ where: { userId } });
    if (!conn) return { connected: false, provider: null, userId };
    return {
      connected: true,
      provider: conn.provider,
      email: conn.email,
      userId,
      lastSyncAt: conn.lastSyncAt?.toISOString?.() ?? null,
    };
  });

  app.delete('/connection/:userId', async (req) => {
    const { userId } = req.params as { userId: string };
    await prisma.emailConnection.deleteMany({ where: { userId } });
    return { success: true };
  });

  app.get('/calendar/connection/:userId', async (req) => {
    const tenantId = tenantOf(req);
    const { userId } = req.params as { userId: string };
    const conn = await prisma.calendarConnection.findFirst({ where: { tenantId, userId } });
    if (!conn) return { connected: false, provider: null, userId };
    return {
      connected: true,
      provider: conn.provider,
      calendarId: conn.calendarId,
      email: conn.email,
      userId,
      syncEnabled: conn.syncEnabled,
      lastSyncAt: conn.lastSyncAt?.toISOString?.() ?? null,
    };
  });

  app.delete('/calendar/connection/:userId', async (req, reply) => {
    const tenantId = tenantOf(req);
    const { userId } = req.params as { userId: string };
    const removed = await prisma.calendarConnection.deleteMany({ where: { tenantId, userId } });
    if (!removed?.count) return fail(reply, 404, 'NOT_CONNECTED', 'No calendar connection found for this user.');
    return { success: true };
  });
}
