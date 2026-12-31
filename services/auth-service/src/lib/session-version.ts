import type { FastifyInstance } from 'fastify';
import { publishAccessState } from '@nexus/service-utils';
import type { AuthPrisma } from '../prisma.js';

/** Run after JWT validation and tenant binding, before evaluating any user grant. */
export function registerSessionVersionGuard(app: FastifyInstance, db: Pick<AuthPrisma, 'user'>) {
  app.addHook('preHandler', async (request, reply) => {
    const member = request.user as { sub: string; tenantId: string; accessVersion?: number; email?: string; type?: string } | undefined;
    if (!member) return;
    if (member.type === 'mfa_challenge' || member.type === 'refresh') return reply.code(401).send();
    if (member.accessVersion === undefined && !member.email) return;
    if (!member.sub || !member.tenantId) return reply.code(401).send();
    const row = await db.user.findFirst({
      where: { id: member.sub, tenantId: member.tenantId, isActive: true, tenant: { isActive: true } },
      select: { accessVersion: true },
    });
    if (!row || row.accessVersion !== (member.accessVersion ?? 0)) {
      return reply.code(401).send({ success: false, error: {
        code: 'SESSION_REVOKED', message: 'Please sign in again.', requestId: request.id,
      } });
    }
    await publishAccessState(member, true).catch(() => request.log.warn('Access cache unavailable'));
  });
}
