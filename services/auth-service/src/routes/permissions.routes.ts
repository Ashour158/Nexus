import type { FastifyInstance } from 'fastify';
import type { JwtPayload } from '@nexus/shared-types';
import { PERMISSIONS, requirePermission } from '@nexus/service-utils';
import { DirectoryUserParam } from '../lib/directory-user-id.js';
import type { AuthPrisma } from '../prisma.js';
import { createUsersService } from '../services/users.service.js';


/**
 * Registers `/api/v1/permissions/*` routes using current membership.
 */
export async function registerPermissionsRoutes(
  app: FastifyInstance,
  prisma: AuthPrisma
): Promise<void> {
  const users = createUsersService(prisma);


  await app.register(
    async (r) => {
      r.get(
        '/users/:id/permissions',
        { preHandler: requirePermission(PERMISSIONS.USERS.READ) },
        async (request, reply) => {
          const { id } = DirectoryUserParam.parse(request.params);
          const jwt = request.user as JwtPayload;
          const permissions = await users.getUserPermissions(jwt.tenantId, id);
          return reply.send({ success: true, data: permissions });
        }
      );
    },
    { prefix: '/api/v1' }
  );
}
