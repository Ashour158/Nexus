import type { FastifyInstance } from 'fastify';
import type { JwtPayload } from '@nexus/shared-types';
import { PERMISSIONS, requirePermission, ValidationError } from '@nexus/service-utils';
import { z } from 'zod';
import type { AuthPrisma } from '../prisma.js';
import type { JwksKeyStore } from '../lib/jwt.js';
import {
  createInvitationsService,
  type InvitationStatus,
} from '../services/invitations.service.js';

const CreateInvitationSchema = z.object({
  email: z.string().email(),
  firstName: z.string().min(1).max(100).optional(),
  lastName: z.string().min(1).max(100).optional(),
  roleIds: z.array(z.string().min(1)).max(20).optional(),
  expiresInDays: z.number().int().min(1).max(30).optional(),
});

const ListQuerySchema = z.object({
  status: z.enum(['PENDING', 'ACCEPTED', 'REVOKED', 'EXPIRED']).optional(),
  email: z.string().email().optional(),
});

const AcceptInvitationSchema = z.object({
  token: z.string().min(16),
  password: z.string().min(1),
  firstName: z.string().min(1).max(100).optional(),
  lastName: z.string().min(1).max(100).optional(),
});

/**
 * Organisation invitations.
 *
 * Two surfaces with different trust:
 * - `/api/v1/invitations` — the admin surface. Authenticated, permission-gated,
 *   tenant-scoped: create, list, revoke.
 * - `/api/v1/auth/invite/*` — the invitee surface. Public, because the invitee
 *   has no account yet and the token is the credential. Registered as a public
 *   prefix by `index.ts`; both routes are rate-limited there.
 */
export async function registerInvitationsRoutes(
  app: FastifyInstance,
  prisma: AuthPrisma,
  keyStore: JwksKeyStore
): Promise<void> {
  const invitations = createInvitationsService({ prisma, keyStore });

  await app.register(
    async (r) => {
      // ─── Admin surface ───────────────────────────────────────────────────
      r.post(
        '/invitations',
        { preHandler: requirePermission(PERMISSIONS.USERS.INVITE) },
        async (request, reply) => {
          const parsed = CreateInvitationSchema.safeParse(request.body);
          if (!parsed.success) {
            throw new ValidationError('Invalid body', parsed.error.flatten());
          }
          const jwt = request.user as JwtPayload;
          const result = await invitations.createInvitation(jwt.tenantId, jwt.sub, parsed.data);
          return reply.code(result.resent ? 200 : 201).send({ success: true, data: result });
        }
      );

      r.get(
        '/invitations',
        { preHandler: requirePermission(PERMISSIONS.USERS.READ) },
        async (request, reply) => {
          const parsed = ListQuerySchema.safeParse(request.query);
          if (!parsed.success) {
            throw new ValidationError('Invalid query', parsed.error.flatten());
          }
          const jwt = request.user as JwtPayload;
          const data = await invitations.listInvitations(jwt.tenantId, {
            status: parsed.data.status as InvitationStatus | undefined,
            email: parsed.data.email,
          });
          return reply.send({ success: true, data: { invitations: data, total: data.length } });
        }
      );

      r.delete(
        '/invitations/:id',
        { preHandler: requirePermission(PERMISSIONS.USERS.INVITE) },
        async (request, reply) => {
          const { id } = request.params as { id: string };
          if (!id) throw new ValidationError('Invitation id is required');
          const jwt = request.user as JwtPayload;
          const data = await invitations.revokeInvitation(jwt.tenantId, jwt.sub, id);
          return reply.send({ success: true, data });
        }
      );

      // ─── Invitee surface (public) ────────────────────────────────────────
      r.get('/auth/invite/:token', async (request, reply) => {
        const { token } = request.params as { token: string };
        const data = await invitations.previewInvitation(token);
        return reply.send({ success: true, data });
      });

      r.post('/auth/invite/accept', async (request, reply) => {
        const parsed = AcceptInvitationSchema.safeParse(request.body);
        if (!parsed.success) {
          throw new ValidationError('Invalid body', parsed.error.flatten());
        }
        const result = await invitations.acceptInvitation(
          request,
          parsed.data,
          { userAgent: request.headers['user-agent'], ip: request.ip }
        );
        if ('mfaRequired' in result && result.mfaRequired) {
          return reply.send({ success: true, data: { mfaRequired: true, mfaToken: result.mfaToken } });
        }
        return reply.code(201).send({ success: true, data: result });
      });
    },
    { prefix: '/api/v1' }
  );
}
