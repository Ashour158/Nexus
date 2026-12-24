import { validTimeZone } from '../lib/time-zone.js';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { JwtPayload } from '@nexus/shared-types';
import { PERMISSIONS, requirePermission } from '@nexus/service-utils';
import type { AuthPrisma } from '../prisma.js';

/**
 * Company profile routes (CRM system-control layer).
 *
 * One `Company` row per tenant. Reads guarded by SETTINGS.READ, the upsert by
 * SETTINGS.UPDATE. Bind tenantId explicitly. Row-level security checks the tenant but does not populate it.
 */
export async function registerCompanyRoutes(
  app: FastifyInstance,
  prisma: AuthPrisma
): Promise<void> {
  const CompanyUpsertSchema = z
    .object({
      name: z.string().min(1).max(200),
      legalName: z.string().max(200).nullish(),
      domain: z.string().max(255).nullish(),
      logoUrl: z.string().url().max(2048).nullish(),
      industry: z.string().max(120).nullish(),
      size: z.string().max(60).nullish(),
      phone: z.string().max(50).nullish(),
      website: z.string().max(2048).nullish(),
      street: z.string().max(255).nullish(),
      city: z.string().max(120).nullish(),
      state: z.string().max(120).nullish(),
      country: z.string().max(120).nullish(),
      postalCode: z.string().max(30).nullish(),
      timezone: z.string().max(60).refine(validTimeZone, 'Unknown time zone').nullish(),
      currency: z.string().max(10).nullish(),
    })
    .strict();

  await app.register(
    async (r) => {
      // GET /api/v1/company — the tenant's company profile, or null if unset.
      r.get(
        '/company',
        { preHandler: requirePermission(PERMISSIONS.SETTINGS.READ) },
        async (req, reply) => {
          const jwt = req.user as JwtPayload;
          const company = await prisma.company.findFirst({
            where: { tenantId: jwt.tenantId },
          });
          const tenant = company ? null : await prisma.tenant.findUnique({
            where:{id:jwt.tenantId},select:{name:true},
          });
          return reply.send({ success: true, data: company ?? tenant });
        }
      );

      // PUT /api/v1/company — upsert the tenant's company profile.
      r.put(
        '/company',
        { preHandler: requirePermission(PERMISSIONS.SETTINGS.UPDATE) },
        async (req, reply) => {
          const jwt = req.user as JwtPayload;
          const parsed = CompanyUpsertSchema.safeParse(req.body);
          if (!parsed.success) return reply.code(400).send({
            success: false, error: { code: 'VALIDATION_ERROR', message: 'Invalid company profile', details: parsed.error.flatten() },
          });
          const body = parsed.data;
          const company = await prisma.$transaction(async tx => {
            const where = { tenantId: jwt.tenantId };
            const existing = await tx.company.findUnique({ where });
            const saved = await tx.company.upsert({
              where, create: { ...body, tenantId: jwt.tenantId }, update: body,
            });
            await tx.auditLog.create({
              data: {
                tenantId: jwt.tenantId,
                userId: jwt.sub,
                action: existing ? 'UPDATE' : 'CREATE',
                resource: 'Company',
                resourceId: saved.id,
                oldValue: existing ? Object.fromEntries(Object.keys(body).map(k=>[k,existing[k as keyof typeof existing]??null])) as object : undefined,
                newValue: body,
                ipAddress: req.ip,
                userAgent: req.headers['user-agent'],
              },
            });
            return saved;
          });

          return reply.send({ success: true, data: company });
        }
      );
    },
    { prefix: '/api/v1' }
  );
}
