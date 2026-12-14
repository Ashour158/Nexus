import type { FastifyInstance } from 'fastify';
import { ServiceDeps, fail, selfOnly, tenantOf } from './types.js';

/** Mailbox and calendar connection status for the settings screen. */
export function registerConnectionRoutes(app: FastifyInstance, deps: ServiceDeps) {
  const { prisma } = deps;

  app.get('/connection/:userId', async (req, reply) => {
    const tenantId = tenantOf(req);
    const userId = selfOnly(req, reply, (req.params as { userId: string }).userId);
    if (!userId) return reply;
    const conn = await prisma.emailConnection.findFirst({ where: { tenantId, userId } });
    if (!conn) return { connected: false, provider: null, userId };
    return {
      connected: true,
      provider: conn.provider,
      email: conn.email,
      userId,
      lastSyncAt: conn.lastSyncAt?.toISOString?.() ?? null,
    };
  });

  app.delete('/connection/:userId', async (req, reply) => {
    const tenantId = tenantOf(req);
    const userId = selfOnly(req, reply, (req.params as { userId: string }).userId);
    if (!userId) return reply;
    await prisma.emailConnection.deleteMany({ where: { tenantId, userId } });
    return { success: true };
  });

  app.get('/calendar/connection/:userId', async (req, reply) => {
    const tenantId = tenantOf(req);
    const userId = selfOnly(req, reply, (req.params as { userId: string }).userId);
    if (!userId) return reply;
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
    const userId = selfOnly(req, reply, (req.params as { userId: string }).userId);
    if (!userId) return reply;
    const removed = await prisma.calendarConnection.deleteMany({ where: { tenantId, userId } });
    if (!removed?.count) return fail(reply, 404, 'NOT_CONNECTED', 'No calendar connection found for this user.');
    return { success: true };
  });
}
