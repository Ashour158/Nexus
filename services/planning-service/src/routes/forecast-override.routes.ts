import { readLedger, freezeLedger, LedgerError } from '../services/forecast-ledger.js';
import { writablePeriod } from '../lib/forecast-period.js';
import { resolveSubtreeOwnerIds } from '../lib/org-subtree.js';
import type { FastifyInstance } from 'fastify';
import { PERMISSIONS, requirePermission, resolveRecordScope } from '@nexus/service-utils';
import type { JwtPayload } from '@nexus/shared-types';
import { Prisma } from '../../../../node_modules/.prisma/planning-client/index.js';
import type { PlanningPrisma } from '../prisma.js';

async function handleLedger(reply: import('fastify').FastifyReply, run: () => Promise<unknown>) {
  try {
    return reply.send({ success: true, data: await run() });
  } catch (error) {
    if (error instanceof LedgerError) return reply.code(error.statusCode).send({ success: false, error: error.message });
    if ((error as { code?: string }).code === 'P2002') return reply.code(409).send({ success: false, error: 'Period already frozen' });
    throw error;
  }
}

async function visibleOwners(jwt: JwtPayload, auth?: string) {
  const scope = resolveRecordScope(jwt.permissions ?? [], 'deals:read');
  if (!scope || scope === 'own') return [jwt.sub];
  if (scope === 'all' && resolveRecordScope(jwt.permissions ?? [], 'reports:read') === 'all') return null;
  return resolveSubtreeOwnerIds(jwt.tenantId, jwt.sub, auth);
}

export async function registerForecastOverrideRoutes(app: FastifyInstance, prisma: PlanningPrisma): Promise<void> {
  app.get('/api/v1/forecast-overrides', { preHandler: requirePermission(PERMISSIONS.DEALS.ASSIGN) }, async (request, reply) => {
    const jwt = (request as any).user as JwtPayload;
    const { periodKey, pipelineScope } = request.query as {
      periodKey?: string;
      pipelineScope?: string;
    };

    const visible = await visibleOwners(jwt, request.headers.authorization);
    const overrides = await prisma.forecastOverride.findMany({
      where: {
        tenantId: jwt.tenantId, ...(visible ? { repId: { in: visible } } : {}),
        ...(periodKey ? { periodKey } : {}),
        ...(pipelineScope !== undefined ? { scopePipelineId: pipelineScope } : {}),
      },
      orderBy: { createdAt: 'desc' },
    });
    return reply.send({ success: true, data: overrides });
  });

  app.put('/api/v1/forecast-overrides', { preHandler: requirePermission(PERMISSIONS.DEALS.ASSIGN) }, async (request, reply) => {
    const jwt = (request as any).user as JwtPayload;
    // Accept BOTH the web contract ({ repId, periodKey, managerOverride, adjustedBy })
    // and the original service contract ({ overrideValue, managerId, originalValue }).
    const body = request.body as {
      periodKey: string;
      repId: string;
      managerId?: string;
      adjustedBy?: string;
      overrideValue?: number | null;
      managerOverride?: number | null;
      note?: string;
      pipelineId?: string | null;
      originalValue?: number;
    };

    if (!body?.periodKey || !body?.repId) {
      return reply.code(400).send({ success: false, error: { code: 'VALIDATION_ERROR', message: 'periodKey and repId are required', requestId: request.id } });
    }

    const scopePipelineId =
      body.pipelineId === undefined || body.pipelineId === null ? '' : body.pipelineId;
    if (!writablePeriod(body.periodKey) || await prisma.forecastFreeze.findFirst({ where: { tenantId: jwt.tenantId, period: body.periodKey } })) return reply.code(409).send({ success: false, error: 'Period closed or undated' });
    const managerId = jwt.sub;
    const visible = await visibleOwners(jwt, request.headers.authorization);
    if (body.repId === managerId || (visible && !visible.includes(body.repId))) {
      return reply.code(403).send({ success: false, error: 'Choose a direct or indirect report' });
    }
    const submission = await prisma.forecastSubmission.findFirst({
      where: { tenantId: jwt.tenantId, period: body.periodKey, ownerId: body.repId },
    });
    if (!submission) return reply.code(409).send({ success: false, error: 'Wait for the rep to submit' });
    // Field-name reconciliation: the web sends `managerOverride`, the original
    // API sends `overrideValue`. A null/omitted value means "clear the override".
    const rawOverride = body.managerOverride ?? body.overrideValue ?? null;

    const existing = await prisma.forecastOverride.findFirst({
      where: {
        tenantId: jwt.tenantId,
        periodKey: body.periodKey,
        repId: body.repId,
        scopePipelineId,
      },
    });

    // Clearing the override: delete the row (revert to the rep commit).
    if (rawOverride === null || rawOverride === undefined) {
      if (existing) await prisma.forecastOverride.delete({ where: { id: existing.id } });
      return reply.send({ success: true, data: null });
    }

    if (typeof rawOverride !== 'number' || !Number.isFinite(rawOverride) || rawOverride < 0) {
      return reply.code(400).send({ success: false, error: 'Invalid override amount' });
    }
    const overrideValue = new Prisma.Decimal(rawOverride);
    const originalValue = new Prisma.Decimal(submission.commitAmount);
    const ov = await prisma.forecastOverride.upsert({
      where: {
        tenantId_periodKey_repId_scopePipelineId: {
          tenantId: jwt.tenantId,
          periodKey: body.periodKey,
          repId: body.repId,
          scopePipelineId,
        },
      },
      create: {
        tenantId: jwt.tenantId,
        periodKey: body.periodKey,
        repId: body.repId,
        scopePipelineId,
        managerId,
        overrideValue,
        originalValue,
        note: body.note,
      },
      update: {
        overrideValue,
        note: body.note ?? null,
        managerId,
        originalValue,
      },
    });
    return reply.send({ success: true, data: ov });
  });

  app.delete('/api/v1/forecast-overrides/:id', { preHandler: requirePermission(PERMISSIONS.DEALS.ASSIGN) }, async (request, reply) => {
    const jwt = (request as any).user as JwtPayload;
    const { id } = request.params as { id: string };
    const existing = await prisma.forecastOverride.findFirst({
      where: { id, tenantId: jwt.tenantId },
    });
    if (!existing) return reply.code(404).send({ success: false, error: { code: 'NOT_FOUND', message: 'Not found', requestId: request.id } });
    if (!writablePeriod(existing.periodKey) || await prisma.forecastFreeze.findFirst({ where: { tenantId: jwt.tenantId, period: existing.periodKey } })) return reply.code(409).send({ success: false, error: 'Period closed' });
    const visible = await visibleOwners(jwt, request.headers.authorization);
    if (visible && !visible.includes(existing.repId)) return reply.code(403).send({ success: false });
    await prisma.forecastOverride.delete({ where: { id, tenantId: jwt.tenantId } });
    return reply.send({ success: true });
  });


  app.get('/api/v1/forecast-overrides/team-summary', { preHandler: requirePermission(PERMISSIONS.REPORTS.READ) }, async (request, reply) => {
    const { periodKey, partial } = request.query as { periodKey?: string; partial?: string };
    if (!periodKey) return reply.code(400).send({ success: false, error: 'periodKey required' });
    return handleLedger(reply, async () => {
      const { chart: _chart, fxRates: _rates, ...summary } = await readLedger(prisma, (request as unknown as { user: JwtPayload }).user, periodKey, request.headers.authorization ?? '', partial === 'true');
      return summary;
    });
  });

  app.post('/api/v1/forecasts/freeze', { preHandler: [requirePermission(PERMISSIONS.SETTINGS.UPDATE), requirePermission(PERMISSIONS.USERS.READ)] }, async (request, reply) => {
    const { period } = (request.body ?? {}) as { period?: string };
    if (!period) return reply.code(400).send({ success: false, error: 'period required' });
    return handleLedger(reply, () => freezeLedger(prisma, (request as unknown as { user: JwtPayload }).user, period, request.headers.authorization ?? ''));
  });
}
