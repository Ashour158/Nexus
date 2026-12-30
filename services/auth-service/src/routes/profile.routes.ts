import { DirectoryUserParam } from '../lib/directory-user-id.js';
import { validTimeZone } from '../lib/time-zone.js';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { JwtPayload } from '@nexus/shared-types';
import type { AuthPrisma } from '../prisma.js';

function isAdmin(jwt: JwtPayload): boolean {
  // Accept the seeded SUPER_ADMIN role too (was admin/ADMIN only, which 403'd
  // the super admin on profile/team routes). Case-insensitive.
  const roles = (jwt.roles ?? []).map((r) => r.toLowerCase());
  return roles.some((r) => r === 'admin' || r === 'super_admin' || r === 'superadmin');
}

/**
 * Strip the secret `passwordHash` (and any legacy secret columns) from a user
 * row before it leaves the service. SECURITY: every profile/team handler returns
 * user records straight from Prisma, which includes `passwordHash` unless we
 * remove it here — a direct credential-hash leak over the API.
 */
function stripHash<T>(row: T): T {
  if (row && typeof row === 'object') {
    const { passwordHash: _passwordHash, mfaSecret: _mfaSecret, bookingToken: _bookingToken, keycloakId: _keycloakId, ...safe } = row as Record<string, unknown>;
    return safe as T;
  }
  return row;
}

export async function registerProfileRoutes(app: FastifyInstance, prisma: AuthPrisma): Promise<void> {
  await app.register(async (r) => {
    r.get('/profile/me', async (req, reply) => {
      const jwt = (req as any).user as JwtPayload;
      const prismaAny = prisma as any;
      const user = await prismaAny.user.findFirst({
        where: { id: jwt.sub, tenantId: jwt.tenantId },
        include: { profile: true, userRoles: { include: { role: true } } },
      });
      if (!user) return reply.code(404).send({ success: false, error: { code: 'NOT_FOUND', message: 'Resource not found', requestId: req.id } });
      const profile = user.profile;
      const tenantId=jwt.tenantId;
      const [manager, department, level] = await Promise.all([
        profile?.managerId ? prisma.user.findFirst({where:{tenantId,id:profile.managerId,isActive:true},select:{firstName:true,lastName:true}}) : null,
        profile?.departmentId ? prisma.department.findFirst({where:{tenantId,id:profile.departmentId},select:{name:true}}) : null,
        profile?.levelId ? prisma.level.findFirst({where:{tenantId,id:profile.levelId},select:{name:true}}) : null,
      ]);
      reply.header('Cache-Control','private, no-store');
      return reply.send({ success: true, data: {...stripHash(user),profile:profile ? {
        ...profile,managerName: manager ? [manager.firstName,manager.lastName].join(' ') : null,
        departmentName:department?.name ?? null,levelName:level?.name ?? null
      } : null} });
    });

    r.get('/profile/users/:id', async (req, reply) => {
      const jwt = (req as any).user as JwtPayload;
      const { id } = DirectoryUserParam.parse(req.params);
      if (!isAdmin(jwt) && jwt.sub !== id) {
        return reply.code(403).send({ success: false, error: { code: 'FORBIDDEN', message: 'Forbidden', requestId: req.id } });
      }
      const prismaAny = prisma as any;
      const user = await prismaAny.user.findFirst({
        where: { id, tenantId: jwt.tenantId },
        include: { profile: true, userRoles: { include: { role: true } } },
      });
      if (!user) return reply.code(404).send({ success: false, error: { code: 'NOT_FOUND', message: 'Resource not found', requestId: req.id } });
      return reply.send({ success: true, data: stripHash(user) });
    });

    const ProfileUpdateSchema = z.object({
      bio:z.string().max(2000).optional(),
      dateOfBirth:z.union([z.literal(''),z.string().date()]).transform(v=>v ? new Date(v) : null).optional(),
      nationality:z.string().max(120).optional(),
      personalEmail:z.union([z.literal(''),z.string().email().max(320)]).optional(),
      linkedInUrl:z.union([z.literal(''),z.string().url().max(2048).regex(/^https:\/\//i)]).optional(),
      twitterHandle:z.string().max(100).optional(),
      githubHandle:z.string().max(100).optional(),
      country:z.string().max(120).optional(),
      city:z.string().max(120).optional(),
      address:z.string().max(500).optional(),
      skills:z.array(z.string().trim().min(1).max(120)).max(100).optional(),
      certifications:z.array(z.object({
        name:z.string().trim().min(1).max(200),issuer:z.string().max(200),year:z.string().regex(/^(?:\d{4})?$/),
      }).strict()).max(100).optional(),
      firstName: z.string().min(1).max(100).optional(),
      lastName: z.string().min(1).max(100).optional(),
      phone: z.string().max(50).optional(),
      locale: z.string().max(10).optional(),
      timezone: z.string().max(50).refine(validTimeZone, 'Unknown time zone').optional(),
      avatarUrl: z.string().url().max(2048).optional(),
      notificationPrefs: z.record(z.string(), z.unknown()).optional(),
      dashboardLayout: z.record(z.string(), z.unknown()).optional(),
    }).strict();

    const AdminProfileUpdateSchema = z.object({
      firstName: z.string().min(1).max(100).optional(),
      lastName: z.string().min(1).max(100).optional(),
      phone: z.string().max(50).optional(),
      locale: z.string().max(10).optional(),
      timezone: z.string().max(50).refine(validTimeZone, 'Unknown time zone').optional(),
      avatarUrl: z.string().url().max(2048).optional(),
      notificationPrefs: z.record(z.string(), z.unknown()).optional(),
      dashboardLayout: z.record(z.string(), z.unknown()).optional(),
    }).strict();

    r.put('/profile/me', async (req, reply) => {
      const jwt = (req as any).user as JwtPayload;
      const body = ProfileUpdateSchema.parse(req.body);
      const userFields = ['firstName', 'lastName', 'phone', 'locale', 'timezone', 'avatarUrl'];
      const userUpdates: Record<string, unknown> = {};
      const profileUpdates: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(body)) {
        if (userFields.includes(key)) userUpdates[key] = value;
        else profileUpdates[key] = value;
      }
      const prismaAny = prisma as any;
      const user = await prismaAny.user.update({
        where: { id_tenantId: { id: jwt.sub, tenantId: jwt.tenantId } },
        data: {
          ...userUpdates,
          profile: {
            upsert: {
              create: { tenantId: jwt.tenantId, ...profileUpdates },
              update: profileUpdates,
            },
          },
        },
        include: { profile: true },
      });
      return reply.send({ success: true, data: stripHash(user) });
    });

    r.put('/profile/users/:id', async (req, reply) => {
      const jwt = (req as any).user as JwtPayload;
      if (!isAdmin(jwt)) return reply.code(403).send({ success: false, error: { code: 'FORBIDDEN', message: 'Forbidden', requestId: req.id } });
      const { id } = DirectoryUserParam.parse(req.params);
      const body = AdminProfileUpdateSchema.parse(req.body);
      const userFields = ['firstName', 'lastName', 'phone', 'locale', 'timezone', 'avatarUrl'];
      const userUpdates: Record<string, unknown> = {};
      const profileUpdates: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(body)) {
        if (userFields.includes(key)) userUpdates[key] = value;
        else profileUpdates[key] = value;
      }
      const prismaAny = prisma as any;
      const user = await prismaAny.user.update({
        where: { id_tenantId: { id, tenantId: jwt.tenantId } },
        data: {
          ...userUpdates,
          profile: {
            upsert: {
              create: { tenantId: jwt.tenantId, ...profileUpdates },
              update: profileUpdates,
            },
          },
        },
        include: { profile: true },
      });
      return reply.send({ success: true, data: stripHash(user) });
    });

    r.post('/profile/me/avatar', async (req, reply) => {
      const jwt = (req as any).user as JwtPayload;
      const { avatarUrl } = req.body as { avatarUrl?: string };
      if (!avatarUrl) return reply.code(400).send({ success: false, error: { code: 'VALIDATION_ERROR', message: 'avatarUrl required', requestId: req.id } });
      const urlSchema = z.string().url().max(2048);
      const validatedUrl = urlSchema.parse(avatarUrl);
      await (prisma as any).user.update({ where: { id_tenantId: { id: jwt.sub, tenantId: jwt.tenantId } }, data: { avatarUrl: validatedUrl } });
      return reply.send({ success: true });
    });

    r.get('/profile/team', async (req, reply) => {
      const jwt = (req as any).user as JwtPayload;
      const q = (req.query as Record<string, string>);
      const page = Math.max(1, Number(q.page ?? 1));
      const limit = Math.min(200, Math.max(1, Number(q.limit ?? 50)));
      const [total, users] = await Promise.all([
        (prisma as any).user.count({ where: { tenantId: jwt.tenantId, isActive: true } }),
        (prisma as any).user.findMany({
          where: { tenantId: jwt.tenantId, isActive: true },
          // The directory must never disclose HR fields, personal contact data or authentication state.
          select: { id:true, email:true, firstName:true,lastName:true,avatarUrl:true,
            profile:{select:{jobTitle:true,department:true,departmentId:true,managerId:true}},
            userRoles:{select:{role:{select:{id:true,name:true}}}} },
          orderBy: [{ firstName: 'asc' },{id:'asc'}],
          skip: (page - 1) * limit,
          take: limit,
        }),
      ]);
      return reply.send({ success: true, data: users.map(stripHash), total, page, limit });
    });
  }, { prefix: '/api/v1' });
}
