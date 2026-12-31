import { computeBlindIndex } from '@nexus/security';
import { contactDecision, emailKey, evidence, suppressedLeads } from '../lib/outreach-identity.js';
import { outreachPreferences } from '../lib/contact-preferences.js';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { CrmPrisma } from '../prisma.js';
import { ReportQuerySpecSchema, runReportQuery } from '../services/reports.query.js';
import { effectiveProbability } from '../lib/forecast-rollup.service.js';
import { verifyInternalServiceToken } from '@nexus/service-utils';

function verifyServiceToken(req: FastifyRequest): boolean {
  return verifyInternalServiceToken(req.headers['x-service-token']);
}

function tenantIdFromRequest(req: FastifyRequest): string | null {
  const raw = req.headers['x-tenant-id'];
  return typeof raw === 'string' && raw.length > 0 ? raw : null;
}

/** Service-to-service reporting APIs (Prompt 29): no end-user JWT. */
export async function registerInternalReportingRoutes(app: FastifyInstance, prisma: CrmPrisma): Promise<void> {
  await app.register(
    async (r) => {
      // Internal projection deliberately exposes only the current salesperson's id.
      r.get('/internal/deals/:id/owner', async (req, reply) => {
        if (!verifyServiceToken(req)) return reply.code(401).send({ success: false });
        const tenantId = tenantIdFromRequest(req);
        const { id } = req.params as { id: string };
        if (!tenantId || !id) return reply.code(400).send({ success: false });
        const data = await prisma.deal.findFirst({
          where: { tenantId, id, deletedAt: null },
          select: { ownerId: true },
        });
        if (!data) return reply.code(404).send({ success: false });
        return reply.send({ success: true, data });
      });

      // Minimal, tenant-bound snapshot. No personal contact fields or arbitrary user filters.
      r.get('/internal/reporting/ledger', async (request, reply) => {
        if (!verifyServiceToken(request)) return reply.code(401).send({ success: false });
        const tenantId = tenantIdFromRequest(request);
        if (!tenantId) return reply.code(400).send({ success: false });
        const page = request.query as { dataset?: string; after?: string };
        if (page.after !== undefined && (typeof page.after !== 'string' || !page.after || page.after.length > 256)) {
          return reply.code(400).send({ success: false });
        }
        const take = 500;
        const options = { take, orderBy: { id: 'asc' as const } };
        const scope = { tenantId, ...(page.after ? { id: { gt: page.after } } : {}) };
        const oldest = page.after ? null : await prisma.outboxMessage.findFirst({
          where: { tenantId, status: { in: ['FAILED', 'PROCESSING', 'PENDING'] } },
          orderBy: { createdAt: 'asc' }, select: { createdAt: true },
        });
        if (page.dataset !== 'contacts' && page.dataset !== 'leads' && page.dataset !== 'deals') return reply.code(400).send({ success: false });
        if (page.dataset === 'contacts' && !page.after) {
          const checks = await prisma.$queryRaw<Array<{ ready: boolean }>>`
            SELECT count(*) = 2 AS ready FROM pg_trigger
            WHERE tgrelid = '"Contact"'::regclass AND tgenabled IN ('O','A')
              AND tgname IN ('reporting_contact_guarded_revision', 'reporting_contact_delta')`;
          if (!checks[0]?.ready) return reply.code(503).send({ success: false });
        }
        const data = page.dataset === 'contacts'
          // Include tombstones. Read revision and values in a single MVCC snapshot.
          ? await prisma.$queryRaw<Array<{ id: string }>>`
              SELECT id, "accountId", "ownerId", "createdAt", "updatedAt", "deletedAt", "isActive",
                "reportingRevision"::text AS "sourceRevision"
              FROM "Contact" WHERE "tenantId" = ${tenantId} AND id > ${page.after ?? ''}
              ORDER BY id ASC LIMIT ${take}`
          : page.dataset === 'leads'
          ? await prisma.lead.findMany({ ...options, where: { ...scope, deletedAt: null },
            select: { id: true, createdAt: true, updatedAt: true, status: true, ownerId: true, source: true } })
          : await prisma.deal.findMany({ ...options, where: { ...scope, deletedAt: null },
            select: { id: true, version: true } });
        return reply.send({ success: true, data, oldest: oldest?.createdAt ?? null,
          next: data.length === take ? data[take - 1]?.id : null });
      });

      /** Deal rows for funnel, snapshots, — filter by tenant + dates. */
      r.get('/internal/reporting/deals', async (req, reply) => {
        if (!verifyServiceToken(req)) return reply.code(401).send({ success: false, error: { code: 'UNAUTHORIZED', message: 'Unauthorized', requestId: req.id } });
        const tenantId = tenantIdFromRequest(req);
        if (!tenantId) return reply.code(400).send({ success: false, error: { code: 'MISSING_X_TENANT_ID', message: 'Missing X-Tenant-Id header', requestId: req.id } });

        const q = req.query as Record<string, string | undefined>;
        const limit = Math.max(1, Math.min(Math.floor(Number(q.limit) || 2000), 5000));
        const includeDeleted = q.includeDeleted === 'true';
        const from = q.from ? new Date(q.from) : undefined;
        const to = q.to ? new Date(q.to) : undefined;
        const pipelineId = q.pipelineId;

        if (q.snapshot === 'true') {
          const snapshot = await openPipelineStages(prisma, tenantId, pipelineId);
          return reply.send({ success: true, snapshot });
        }

        const deals = await prisma.deal.findMany({
          where: {
            tenantId, deletedAt: includeDeleted ? {} : null,
            ...(q.cursor ? { id: { gt: q.cursor } } : {}),
            ...(from || to
              ? {
                  createdAt: {
                    ...(from ? { gte: from } : {}),
                    ...(to ? { lte: to } : {}),
                  },
                }
              : {}),
            ...(pipelineId && pipelineId !== 'all' ? { pipelineId } : {}),
          },
          include: { stage: true },
          take: limit + 1,
          // Baseline scans include tombstones and use stable keyset pagination.
          orderBy: includeDeleted || q.cursor ? { id: 'asc' } : { createdAt: 'desc' },
        });

        const data = deals.slice(0, limit).map((d) => ({
          id: d.id,
          name: d.name,
          ownerId: d.ownerId,
          accountId: d.accountId,
          pipelineId: d.pipelineId,
          stageId: d.stageId,
          stage: d.stage.name,
          currency: d.currency,
          value: Number(d.amount),
          amount: Number(d.amount),
          probability: d.probability,
          stageProbability: effectiveProbability(d),
          forecastCategory: d.forecastCategory,
          version: d.version,
          deletedAt: d.deletedAt?.toISOString() ?? null,
          expectedCloseDate: d.expectedCloseDate?.toISOString() ?? null,
          actualCloseDate: d.actualCloseDate?.toISOString(),
          source: d.source,
          lostReason: d.lostReason,
          createdAt: d.createdAt.toISOString(),
          updatedAt: d.updatedAt.toISOString(),
          status: d.status,
          wonAt: d.status === 'WON' && d.actualCloseDate ? d.actualCloseDate.toISOString() : undefined,
          lostAt: d.status === 'LOST' ? d.actualCloseDate?.toISOString() : undefined,
        }));

        const hasMore = deals.length > limit;
        return reply.send({ success: true, data, hasMore, nextCursor: hasMore && includeDeleted ? data[limit - 1].id : null });
      });

      /** Cohort-style aggregates (rep / industry / rough size bucket). */
      r.get('/internal/reporting/deals/cohort', async (req, reply) => {
        if (!verifyServiceToken(req)) return reply.code(401).send({ success: false, error: { code: 'UNAUTHORIZED', message: 'Unauthorized', requestId: req.id } });
        const tenantId = tenantIdFromRequest(req);
        if (!tenantId) return reply.code(400).send({ success: false, error: { code: 'MISSING_X_TENANT_ID', message: 'Missing X-Tenant-Id header', requestId: req.id } });

        const q = req.query as Record<string, string | undefined>;
        const groupBy = q.groupBy === 'industry' ? 'industry' : 'ownerId';
        const from = q.from ? new Date(q.from) : undefined;
        const to = q.to ? new Date(q.to) : undefined;

        const deals = await prisma.deal.findMany({
          where: {
            tenantId,
            ...(from || to
              ? {
                  createdAt: {
                    ...(from ? { gte: from } : {}),
                    ...(to ? { lte: to } : {}),
                  },
                }
              : {}),
          },
          include: {
            account: { select: { industry: true, annualRevenue: true } },
          },
        });

        type Row = {
          group: string;
          count: number;
          totalAmount: number;
          avgCycleDays: number | null;
        };
        const map = new Map<string, { count: number; totalAmount: number; cycleSum: number; cycleN: number }>();

        function keyForDeal(d: (typeof deals)[0]): string {
          if (groupBy === 'industry') return d.account?.industry ?? 'Unknown';
          return d.ownerId;
        }

        for (const d of deals) {
          const k = keyForDeal(d);
          const agg = map.get(k) ?? { count: 0, totalAmount: 0, cycleSum: 0, cycleN: 0 };
          agg.count += 1;
          agg.totalAmount += Number(d.amount);
          const close = d.actualCloseDate ?? d.updatedAt;
          const days = (close.getTime() - d.createdAt.getTime()) / 86400000;
          if (Number.isFinite(days) && days >= 0 && days < 730) {
            agg.cycleSum += days;
            agg.cycleN += 1;
          }
          map.set(k, agg);
        }

        const data: Row[] = Array.from(map.entries()).map(([group, agg]) => ({
          group,
          count: agg.count,
          totalAmount: Math.round(agg.totalAmount * 100) / 100,
          avgCycleDays:
            agg.cycleN > 0 ? Math.round((agg.cycleSum / agg.cycleN) * 10) / 10 : null,
        }));

        return reply.send({ success: true, data: { groupBy, rows: data } });
      });

      /**
       * Run a report spec for a tenant with no end-user JWT (scheduled reports).
       *
       * Same engine as `POST /api/v1/reports/query`; the tenant comes from
       * `x-tenant-id`, never from the body, so a caller cannot read another
       * tenant's rows by editing the payload. Before this route existed the
       * scheduled path could only reach the deals dataset, so every other
       * dataset came back empty and flagged degraded.
       */
      // BI compiles physical names and joins. Withhold datasets carrying a
      // field denial rather than letting a calculated measure bypass it.
      r.post('/internal/reporting/field-access', async (req, reply) => {
        const tenantId = tenantIdFromRequest(req);
        if (!tenantId || !verifyServiceToken(req)) return reply.code(403).send({ success: false });
        const parsed = z.object({
          modules: z.array(z.string().min(1)).min(1).max(32),
          roles: z.array(z.string().min(1)).min(1).max(100),
        }).safeParse(req.body);
        if (!parsed.success) return reply.code(422).send({ success: false });
        const denial = await prisma.fieldPermission.findFirst({ where: {
          tenantId, deletedAt: null, canRead: false,
          roleName: { in: parsed.data.roles }, module: { in: parsed.data.modules },
        }, select: { id: true } });
        // ClickHouse and background snapshots cannot apply per-record
        // sharing. An unqualified read grant still needs public defaults
        // on every CRM source, including joins. Missing defaults are private.
        const sources = [...new Set(parsed.data.modules.filter(module =>
          ['deal', 'lead', 'account', 'contact'].includes(module)))];
        const visible = sources.length && !denial ? await prisma.orgWideDefault.findMany({
          where: { tenantId, module: { in: sources }, accessLevel: { in: ['PUBLIC_READ', 'PUBLIC_READ_WRITE'] } },
          select: { module: true },
        }) : [];
        return { success: true, data: { allowed: !denial && sources.every(module =>
          visible.some(defaults => defaults.module === module)) } };
      });

      r.post('/internal/reporting/query', async (req, reply) => {
        if (!verifyServiceToken(req)) {
          return reply.code(401).send({ success: false, error: { code: 'UNAUTHORIZED', message: 'Unauthorized', requestId: req.id } });
        }
        const tenantId = tenantIdFromRequest(req);
        if (!tenantId) {
          return reply.code(400).send({ success: false, error: { code: 'MISSING_X_TENANT_ID', message: 'Missing X-Tenant-Id header', requestId: req.id } });
        }
        const parsed = z
          .object({ querySpec: ReportQuerySpecSchema, audience: z.array(z.object({
            sub: z.string().min(1), roles: z.array(z.string()), permissions: z.array(z.string()),
          })).min(1).max(101).optional() })
          .safeParse(req.body ?? {});
        if (!parsed.success) {
          return reply.code(422).send({
            success: false,
            error: { code: 'VALIDATION_ERROR', message: 'Invalid querySpec', details: parsed.error.flatten(), requestId: req.id },
          });
        }
        const result = await runReportQuery(prisma, tenantId, parsed.data.querySpec, parsed.data.audience);
        return reply.send({ success: true, data: result });
      });

      /**
       * Resolve who a cadence step should contact: the email and phone on a
       * contact or lead record, scoped to the tenant in `x-tenant-id`.
       *
       * cadence-service used to call `GET /api/v1/contacts/:id` with the shared
       * service token in an Authorization header. That route needs an end-user
       * JWT, so every lookup was 401, cadence read it as "no email on the
       * record", and no cadence email was ever sent.
       */
      r.get('/internal/reporting/recipient/:objectType/:objectId', async (req, reply) => {
        if (!verifyServiceToken(req)) {
          return reply.code(401).send({ success: false, error: { code: 'UNAUTHORIZED', message: 'Unauthorized', requestId: req.id } });
        }
        const tenantId = tenantIdFromRequest(req);
        if (!tenantId) {
          return reply.code(400).send({ success: false, error: { code: 'MISSING_X_TENANT_ID', message: 'Missing X-Tenant-Id header', requestId: req.id } });
        }
        const params = req.params as { objectType?: string; objectId?: string };
        const objectType = String(params.objectType ?? '').toUpperCase();
        const objectId = String(params.objectId ?? '');
        if (!objectId) {
          return reply.code(400).send({ success: false, error: { code: 'VALIDATION_ERROR', message: 'objectId is required', requestId: req.id } });
        }

        if (objectType === 'CONTACT') {
          const contact = await prisma.contact.findFirst({
            where: { id: objectId, tenantId, deletedAt: null, isActive: true },
            select: {
              id: true, email: true, phone: true, mobile: true, doNotEmail: true, doNotCall: true,
              consents: { where: { tenantId }, select: evidence },
            },
          });
          if (!contact) {
            return reply.code(404).send({ success: false, error: { code: 'NOT_FOUND', message: 'Contact not found', requestId: req.id } });
          }
          const blocked = await suppressedLeads(prisma, tenantId, [emailKey(contact.email)]);
          const decision = contactDecision(contact, blocked.size > 0);
          return reply.send({
            success: true,
            data: {
              objectType: 'CONTACT',
              objectId: contact.id,
              email: contact.email,
              phone: contact.phone ?? contact.mobile ?? null,
              doNotEmail: decision.doNotEmail,
              doNotCall: decision.doNotCall,
              doNotSms: decision.doNotSms,
              doNotWhatsApp: decision.doNotWhatsApp,
            },
          });
        }

        if (objectType === 'LEAD') {
          const lead = await prisma.lead.findFirst({
            where: { id: objectId, tenantId, deletedAt: null, convertedAt: null, status: { not: 'CONVERTED' } },
            select: { id: true, email: true, phone: true, doNotContact: true, gdprConsent: true, gdprConsentAt: true },
          });
          if (!lead) {
            return reply.code(404).send({ success: false, error: { code: 'NOT_FOUND', message: 'Lead not found', requestId: req.id } });
          }
          const address = emailKey(lead.email);
          const blocked = await suppressedLeads(prisma, tenantId, [address]);
          const matched = address ? await prisma.contact.findMany({
            where: { tenantId, deletedAt: {}, OR: [{ emailHash: computeBlindIndex(address) }, { emailHash: null }] },
            select: {
              email: true, doNotEmail: true, doNotCall: true,
              consents: { where: { tenantId }, select: evidence },
            },
          }) : [];
          const restrictions = matched.filter(row => emailKey(row.email) === address)
            .map(row => outreachPreferences(row));
          const suppressed = lead.doNotContact || blocked.size > 0;
          return reply.send({
            success: true,
            data: {
              objectType: 'LEAD',
              objectId: lead.id,
              email: lead.email,
              phone: lead.phone,
              // Lead carries one opt-out flag; report it as both so a caller
              // never emails or dials a lead who asked not to be contacted.
              doNotEmail: suppressed || !lead.gdprConsent || !lead.gdprConsentAt || restrictions.some(row => row.doNotEmail),
              doNotCall: suppressed || restrictions.some(row => row.doNotCall),
              doNotSms: suppressed || restrictions.some(row => row.doNotSms),
              doNotWhatsApp: suppressed || restrictions.some(row => row.doNotWhatsApp),
            },
          });
        }

        return reply.code(400).send({
          success: false,
          error: { code: 'VALIDATION_ERROR', message: 'objectType must be CONTACT or LEAD', requestId: req.id },
        });
      });
    },
    { prefix: '/api/v1' }
  );
}

// Restrict example IDs only after counting the entire open pipeline.
export async function openPipelineStages(prisma: Pick<CrmPrisma, '$queryRaw'>, tenantId: string, pipelineId?: string) {
  const filter = pipelineId && pipelineId !== 'all' ? pipelineId : null;
  return prisma.$queryRaw`
    SELECT s.name AS stage, d.currency, count(*)::int AS "dealCount",
           CASE WHEN d.currency NOT IN ('KWD', 'BHD', 'OMR', 'JOD', 'TND', 'IQD', 'LYD')
                     AND sum(d.amount) = round(sum(d.amount), 2)
                THEN round(sum(d.amount), 2)::text
                ELSE sum(d.amount)::text END AS "totalValue",
           (array_agg(d.id ORDER BY d."createdAt" DESC, d.id))[1:100] AS "dealIds"
      FROM "Deal" d JOIN "Stage" s ON s.id = d."stageId" AND s."tenantId" = d."tenantId"
      WHERE d."tenantId" = ${tenantId} AND d."deletedAt" IS NULL AND d.status = 'OPEN'
        AND d."forecastCategory" IN ('PIPELINE', 'BEST_CASE', 'COMMIT')
        AND (${filter}::text IS NULL OR d."pipelineId" = ${filter})
      GROUP BY s.name, d.currency
  `;
}
