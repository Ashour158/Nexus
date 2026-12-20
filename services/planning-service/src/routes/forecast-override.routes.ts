import { writablePeriod } from '../lib/forecast-period.js';
import { resolveSubtreeOwnerIds } from '../lib/org-subtree.js';
import type { FastifyInstance } from 'fastify';
import { PERMISSIONS, requirePermission } from '@nexus/service-utils';
import type { JwtPayload } from '@nexus/shared-types';
import { Prisma } from '../../../../node_modules/.prisma/planning-client/index.js';
import type { PlanningPrisma } from '../prisma.js';

const FETCH_TIMEOUT_MS = 5_000;

async function visibleOwners(jwt: JwtPayload, auth?: string) {
  if (jwt.roles?.some(role => ['ADMIN', 'SUPER_ADMIN', 'TENANT_ADMIN'].includes(role))) return null;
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
    if (!writablePeriod(body.periodKey)) return reply.code(409).send({ success: false, error: 'Period closed or undated' });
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
    if (!writablePeriod(existing.periodKey)) return reply.code(409).send({ success: false, error: 'Period closed' });
    const visible = await visibleOwners(jwt, request.headers.authorization);
    if (visible && !visible.includes(existing.repId)) return reply.code(403).send({ success: false });
    await prisma.forecastOverride.delete({ where: { id, tenantId: jwt.tenantId } });
    return reply.send({ success: true });
  });

  app.get('/api/v1/forecast-overrides/team-summary', { preHandler: requirePermission(PERMISSIONS.DEALS.ASSIGN) }, async (request, reply) => {
    const jwt = (request as any).user as JwtPayload;
    const { periodKey } = request.query as { periodKey?: string };
    if (!periodKey) return reply.code(400).send({ success: false, error: { code: 'VALIDATION_ERROR', message: 'periodKey required', requestId: request.id } });

    const crmBase = process.env.CRM_SERVICE_URL ?? 'http://localhost:3001';
    const qs = new URLSearchParams({
      periodKey,
    }).toString();
    let repForecasts: Array<{
      ownerId: string;
      ownerName: string;
      totalValue: number;
      weightedValue: number;
      commitTotal: number;
      bestCaseTotal?: number;
    }> = [];
    const crmController = new AbortController();
    const crmTimer = setTimeout(() => crmController.abort(), FETCH_TIMEOUT_MS);
    try {
      const crmRes = await fetch(`${crmBase}/api/v1/forecast/rep-summary?${qs}`, {
        headers: {
          authorization: request.headers.authorization ?? '',
          'x-tenant-id': jwt.tenantId,
        },
        signal: crmController.signal,
      });
      if (crmRes.status === 403) return reply.code(403).send({ success: false, error: 'No access to team forecast' });
      const crmBody = (await crmRes.json()) as {
        success?: boolean;
        data?: typeof repForecasts;
      };
      if (!crmRes.ok || crmBody.success === false || !Array.isArray(crmBody.data)) throw new Error('CRM unavailable');
      repForecasts = crmBody.data;
    } catch {
      return reply.code(503).send({ success: false, error: 'Rep forecasts unavailable' });
    } finally {
      clearTimeout(crmTimer);
    }

    const overrides = await prisma.forecastOverride.findMany({
      where: { tenantId: jwt.tenantId, periodKey, scopePipelineId: '' },
    });
    const overrideMap = new Map(overrides.map((o) => [o.repId, o]));

    // Quota attainment inputs: actuals (analytics closed-won by rep) vs quota
    // (planning QuotaTarget) for this period. Both fail-open to empty maps so a
    // downstream outage leaves attainment explicitly unavailable.
    let year: number;
    let quarter: number | undefined;
    try {
      ({ year, quarter } = periodKeyToYearQuarter(periodKey));
    } catch {
      return reply.code(400).send({ success: false, error: { code: 'VALIDATION_ERROR', message: `Unsupported periodKey: ${periodKey}`, requestId: request.id } });
    }
    const actualByRep = new Map<string, number>();
    const incomplete = new Set<string>();
    let actualsAvailable = false;
    let baseCurrency: string | null = null;
    const aController = new AbortController();
    const aTimer = setTimeout(() => aController.abort(), FETCH_TIMEOUT_MS);
    try {
      const analyticsBase = process.env.ANALYTICS_SERVICE_URL ?? 'http://localhost:3008';
      const aQs = new URLSearchParams({ year: String(year) });
      if (quarter) aQs.set('quarter', String(quarter));
      const aRes = await fetch(`${analyticsBase}/api/v1/analytics/revenue/by-rep?${aQs.toString()}`, {
        headers: {
          authorization: request.headers.authorization ?? '',
          'x-tenant-id': jwt.tenantId,
          'x-service-token': process.env.INTERNAL_SERVICE_TOKEN ?? '',
        },
        signal: aController.signal,
      });
      const aBody = (await aRes.json()) as {
        data?: Array<{ ownerId: string; totalRevenue: number | string; excludedCount?: number; baseCurrency?: string | null }>;
      };
      if (aRes.ok && Array.isArray(aBody.data) && !/^\d{4}-\d{2}$/.test(periodKey)) {
        actualsAvailable = true;
        for (const row of aBody.data) {
          if (!row.baseCurrency || row.excludedCount || row.totalRevenue == null) incomplete.add(row.ownerId);
          else {
            baseCurrency = row.baseCurrency;
            actualByRep.set(row.ownerId, Number(row.totalRevenue));
          }
        }
      }
    } catch {
      /* fail-open: no actuals */
    } finally {
      clearTimeout(aTimer);
    }

    const quotaByRep = new Map<string, number>();
    try {
      const plan = await prisma.quotaPlan.findFirst({
        where: { tenantId: jwt.tenantId, year, quarter: quarter ?? null, isActive: true, type: 'REVENUE' },
        include: { targets: true },
        orderBy: { createdAt: 'desc' },
      });
      if (plan && plan.currency === baseCurrency) for (const t of plan.targets) quotaByRep.set(t.ownerId, Number(t.targetValue));
    } catch {
      /* fail-open: no quota */
    }

    const visible = await visibleOwners(jwt, request.headers.authorization);
    const submissions = await prisma.forecastSubmission.findMany({ where: {
      tenantId: jwt.tenantId, period: periodKey, ...(visible ? { ownerId: { in: visible } } : {}),
    } });
    const submitted = new Map(submissions.map(row => [row.ownerId, row]));
    for (const [ownerId, submission] of submitted) {
      if (!repForecasts.some(rep => rep.ownerId === ownerId)) {
        repForecasts.push({ ownerId, ownerName: ownerId, commitTotal: Number(submission.commitAmount), weightedValue: 0, totalValue: 0 });
      }
    }
    const reps = repForecasts.filter(rep => !visible || visible.includes(rep.ownerId)).map((rep) => {
      const override = overrideMap.get(rep.ownerId);
      const submission = submitted.get(rep.ownerId);
      const repCommit = submission ? Number(submission.commitAmount) : rep.commitTotal;
      const overrideValue = override ? Number(override.overrideValue) : null;
      const finalForecast = overrideValue ?? repCommit;
      const quota = quotaByRep.get(rep.ownerId) ?? null;
      const actual = actualsAvailable && !incomplete.has(rep.ownerId) ? actualByRep.get(rep.ownerId) ?? 0 : null;
      const attainment = quota && quota > 0 && actual != null ? Number(((actual / quota) * 100).toFixed(1)) : null;
      return {
        repId: rep.ownerId,
        submitted: Boolean(submission),
        submittedAt: submission?.submittedAt ?? null,
        bestCase: submission ? Number(submission.bestCaseAmount) : rep.bestCaseTotal ?? null,
        pipeline: submission ? Number(submission.pipelineAmount) : rep.totalValue,
        repName: rep.ownerName,
        // Original service fields (retained for back-compat).
        repCommit,
        managerOverride: overrideValue,
        finalForecast,
        overrideNote: override?.note ?? null,
        adjustmentDelta: overrideValue !== null ? overrideValue - repCommit : 0,
        // Web-contract field names (apps/web forecast/page.tsx reads these).
        weightedCommit: repCommit,
        override: overrideValue,
        attainment,
        quota,
        actual,
      };
    });

    const totals = reps.reduce(
      (acc, r) => ({
        repTotal: new Prisma.Decimal(acc.repTotal).plus(r.repCommit).toNumber(),
        managerTotal: new Prisma.Decimal(acc.managerTotal).plus(r.finalForecast).toNumber(),
      }),
      { repTotal: 0, managerTotal: 0 }
    );

    return reply.send({ success: true, data: { reps, totals } });
  });
}

/** Map a period key ("2026-Q2" | "this_quarter" | "this_year" | …) to year+quarter.
 *  Throws on unsupported keys so a typo (e.g. "2026Q2") can't silently resolve to
 *  the current year and return misleading attainment. */
function periodKeyToYearQuarter(periodKey: string): { year: number; quarter?: number } {
  const key = periodKey.trim();
  const q = /^Q([1-4])-(\d{4})$/.exec(key);
  if (q) return { year: Number(q[2]), quarter: Number(q[1]) };
  const q2 = /^(\d{4})-Q([1-4])$/.exec(key);
  if (q2) return { year: Number(q2[1]), quarter: Number(q2[2]) };
  const year4 = /^(\d{4})$/.exec(key);
  if (year4) return { year: Number(year4[1]) };
  // The web pages use month pickers (YYYY-MM). Mapping a month to its quarter
  // is deterministic — unlike the typo cases below, nothing silently resolves
  // to "current period".
  const ym = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(key);
  if (ym) return { year: Number(ym[1]), quarter: Math.floor((Number(ym[2]) - 1) / 3) + 1 };
  const now = new Date();
  const year = now.getUTCFullYear();
  if (key === 'this_quarter') return { year, quarter: Math.floor(now.getUTCMonth() / 3) + 1 };
  if (key === 'next_quarter') {
    const nq = Math.floor(now.getUTCMonth() / 3) + 2;
    return nq > 4 ? { year: year + 1, quarter: nq - 4 } : { year, quarter: nq };
  }
  if (key === 'this_month') return { year, quarter: Math.floor(now.getUTCMonth() / 3) + 1 };
  if (key === 'this_year') return { year };
  throw new Error(`Unsupported periodKey: ${JSON.stringify(periodKey)}`);
}
