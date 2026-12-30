import { RecordDealPatch } from '../lib/record-patch.js';
import { checkLegacyRenewal, renewalDealSchema } from '../lib/desk-renewal.js';
import { ratesService } from '../lib/currency.js';
import { eligibleLeadOwner } from '../lib/lead-assignee.js';
import { requireEditableInput } from '../lib/write-guards.js';
import { TOPICS } from '@nexus/kafka';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { JwtPayload } from '@nexus/shared-types';
import {
  PERMISSIONS,
  salesCalendar,
  isTenantScopedClient,
  resolveRecordScope,
  checkPermission,
  requirePermission,
  ValidationError,
} from '@nexus/service-utils';
import type { NexusProducer } from '@nexus/kafka';
import {
  AddDealContactSchema,
  DealListQuerySchema,
  IdParamSchema,
  MarkDealLostSchema,
  MeddicicDataSchema,
  MoveDealStageSchema,
  PaginationSchema,
} from '@nexus/validation';
import { Prisma } from '../../../../node_modules/.prisma/crm-client/index.js';
import type { CrmPrisma } from '../prisma.js';
import { createDealsService } from '../services/deals.service.js';
import { resolveForecastWindow } from './forecast.routes.js';
import { createAttachmentsService } from '../services/attachments.service.js';
import { mondayUtc } from '../lib/weekly-pipeline.js';
import { createQuoteProjectionsService } from '../services/quote-projections.service.js';
import { regulated, reviewKey } from '../lib/regulated-review.js';
import { getFieldHistory } from '../lib/field-history.js';
import { getReadBlockedFields } from '../lib/write-guards.js';
import { parentSharingRefusal } from '../lib/record-sharing-guard.js';
import { uploadToStorage } from '../lib/storage.js';
import { createSalesRecordsUseCase } from '../use-cases/sales-records.use-case.js';
import { type CrmReadAccessContext, buildReadAccessContext, resolveSubordinateIds } from '../lib/access-context.js';
import { interceptForReview } from '../lib/review-process.js';
import { guardRecordWrite, partitionWritableRecords } from '../lib/record-write-guard.js';
import { type AccessibleRecord, canAccessRecord, filterReadableRecords } from '../lib/sharing.js';
import { resolveAssignee } from '../lib/assignment.js';
import { withIdempotency } from '../lib/idempotency.js';
import type { EngineContext } from '@nexus/domain-core';
import { fileRecycleItem } from '../lib/internal-services.js';

// ─── Local param schemas ────────────────────────────────────────────────────

/** Params for `/deals/:id/contacts/:contactId`. */
const DealContactParamsSchema = z.object({
  id: z.string().cuid(),
  contactId: z.string().cuid(),
});
const MassIdsSchema = z.object({ ids: z.array(z.string().cuid()).min(1).max(200) });
const DealMassUpdateSchema = z.object({
  ids: z.array(z.string().cuid()).min(1).max(200),
  data: z.object({
    ownerId: z.string().cuid().optional(),
    stageId: z.string().cuid().optional(),
    forecastCategory: z.enum(['PIPELINE', 'BEST_CASE', 'COMMIT', 'CLOSED', 'OMITTED']).optional(),
  }),
});
const AttachmentBodySchema = z.object({
  fileName: z.string().min(1),
  fileSize: z.number().int().min(0),
  mimeType: z.string().min(1),
  contentBase64: z.string().optional(),
  storageKey: z.string().optional(),
});
const AttachmentIdParamSchema = z.object({
  id: z.string().cuid(),
  attachmentId: z.string().cuid(),
});
const ConvertToRenewalSchema = z.object({
  contractEndDate: z.string().datetime().nullable().optional(),
  renewalProbability: z.number().int().min(0).max(100).nullable().optional(),
});

// ─── Registration ───────────────────────────────────────────────────────────

/**
 * Registers the `/api/v1/deals/*` route family (Section 34.2 → "Deals").
 *
 * All routes require an authenticated JWT (supplied by the service-level
 * `authHook`) and a per-route permission check from Section 35.2. Tenant
 * isolation flows automatically via the Prisma `$extends` guard in
 * {@link CrmPrisma}, but every handler still asserts `tenantId` on the
 * inputs it passes to the service layer to keep the contract explicit.
 */

export async function registerDealsRoutes(
  app: FastifyInstance,
  prisma: CrmPrisma,
  producer: NexusProducer
): Promise<void> {
  const deals = createDealsService(prisma, producer);
  // A scoped Prisma delegate starts a transaction and installs RLS for every
  // operation. Group the ownership, FLS, rows and sharing reads into a single
  // binding for seller snapshots. Resolve remote hierarchy outside the pool.
  async function readPortfolio<T extends AccessibleRecord>(
    module: 'deal' | 'account',
    jwt: JwtPayload,
    authorization: string | undefined,
    fetchRows: (db: CrmPrisma, access: CrmReadAccessContext, blocked: Set<string>) => Promise<T[]>,
    inheritedTeam?: ReadonlySet<string>,
    singleBatch = true,
  ) {
    const own = resolveRecordScope(jwt.permissions ?? [], module + 's:read') === 'own';
    const read = async (db: CrmPrisma) => {
      const access = await buildReadAccessContext(jwt, module, authorization, db);
      const blocked = await getReadBlockedFields(db, jwt.tenantId, module, access.roles);
      const candidates = await fetchRows(db, access, blocked);
      const team = access.teamIds ?? inheritedTeam;
      const needsTeam = !team && candidates.some(row => row.ownerId && row.ownerId !== jwt.sub);
      if (!needsTeam && candidates.length <= 5000) {
        const rows = await filterReadableRecords(db, jwt.tenantId, jwt, module, candidates, team);
        return { rows, blocked, team, filtered: true, needsTeam };
      }
      return { rows: candidates, blocked, team, filtered: false, needsTeam };
    };
    // Only the own scope cannot make an auth-service call during ownership
    // resolution. A manual share of a colleague's record takes the path below.
    const result = own && singleBatch && isTenantScopedClient(prisma)
      ? await prisma.$transaction(tx => read(tx as unknown as CrmPrisma))
      : await read(prisma);
    if (result.filtered) return result;
    const team = result.needsTeam ? await resolveSubordinateIds(jwt, authorization) : result.team;
    const rows: T[] = [];
    for (let i = 0; i < result.rows.length; i += 5000) {
      rows.push(...await filterReadableRecords(prisma, jwt.tenantId, jwt, module,
        result.rows.slice(i, i + 5000), team));
    }
    return { rows, blocked: result.blocked, team };
  }

  async function salesSnapshot(
    jwt: JwtPayload,
    authorization?: string,
    reportOnly = false,
    inspectionWeeks?: number,
    dashboard = false
  ) {
    // One consistent snapshot of the deal rows. The register's offset scan used
    // to recount and hydrate every page, including unrelated notes and JSON.
    // Keep the same tenant, ownership and sharing rules as the register.
    const { rows: visible, blocked, team: subordinates } = await readPortfolio(
      'deal', jwt, authorization, (db, access) => db.deal.findMany({
        where: {
          tenantId: jwt.tenantId, deletedAt: null, status: { not: 'DORMANT' },
          isWorkspaceSample: false, AND: [access.ownershipWhere],
        },
        orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }],
        select: {
          id: true, name: true, pipelineId: true, stageId: true, ownerId: true, territoryId: true,
          currency: true, amount: true, status: true, probability: true,
          actualCloseDate: true, expectedCloseDate: true, createdAt: true, accountId: true,
          updatedAt: true, stageEnteredAt: true, forecastCategory: true,
          // Reports need neither the AI explanation JSON nor the dashboard controls.
          ...(!reportOnly && !inspectionWeeks && {
            version: true, contractEndDate: true, isRenewal: true,
            aiInsights: true, aiScoredAt: true, aiWinProbability: true,
          }),
        },
      }));
    const rows: Record<string, unknown>[] = [];
    const totals = new Map<string, Prisma.Decimal>();
    for (const candidate of visible) {
      // Sharing requires the original owner and territory. Only the masked
      // projection may contribute money or scores to the result.
      const row: Record<string, unknown> = candidate;
      for (const key of blocked) delete row[key];
      const currency = String(row.currency ?? '');
      if (row.status === 'OPEN' && currency && row.amount != null) {
        totals.set(currency, (totals.get(currency) ?? new Prisma.Decimal(0)).plus(String(row.amount)));
      }
      const insights = row.aiInsights;
      delete row.territoryId;
      delete row.aiInsights;
      if (typeof row.aiWinProbability === 'number' && row.aiScoredAt &&
          insights && typeof insights === 'object' && 'lowData' in insights && insights.lowData === false) {
        row.aiLowData = false;
      } else {
        delete row.aiWinProbability;
        delete row.aiScoredAt;
      }
      rows.push(row);
    }
    // A readable deal alone is not a grant to disclose its customer. Resolve
    // only the surviving foreign keys, in bounded batches, under account rules.
    if ((reportOnly || dashboard) && rows.some(row => typeof row.accountId === 'string') &&
        checkPermission(jwt.permissions ?? [], PERMISSIONS.ACCOUNTS.READ) &&
        !blocked.has('accountId') && !blocked.has('accountName') && !blocked.has('account')) {
      const ids = [...new Set(rows.flatMap(row => typeof row.accountId === 'string' ? [row.accountId] : []))];
      const accounts = await readPortfolio('account', jwt, authorization, async (db, access, hidden) => {
        const matches: { id: string; ownerId: string; name: string; territoryId: string | null }[] = [];
        if (hidden.has('name')) return matches;
        for (let start = 0; start < ids.length; start += 5000) {
          matches.push(...await db.account.findMany({
            where: { tenantId: jwt.tenantId, deletedAt: null, id: { in: ids.slice(start, start + 5000) },
              AND: [access.ownershipWhere] },
            select: { id: true, name: true, ownerId: true, territoryId: true },
          }));
        }
        return matches;
      }, subordinates, ids.length <= 5000);
      const names = new Map(accounts.rows.map(account => [account.id, account.name]));
      for (const row of rows) {
        const name = typeof row.accountId === 'string' && names.get(row.accountId);
        if (name) row.accountName = name;
      }
    }
    if (reportOnly && rows.length) {
      const codes = new Set(rows.map(row=>row.currency));
      const rates=await ratesService.snapshot(jwt.tenantId);
      const base = rates.baseCurrency || (codes.size===1 && typeof rows[0]?.currency==='string'?rows[0].currency:null);
      for(const row of rows){
        row.reportingCurrency=base;
        if(!base || row.amount==null || !row.currency) {row.reportingAmount=null;continue;}
        if(row.currency===base){row.reportingAmount=Number(row.amount);continue;}
        const value=await ratesService.convertToBase(jwt.tenantId,Number(row.amount),String(row.currency));
        row.reportingAmount=value.resolved?value.baseAmount:null;
      }
    }
    if (inspectionWeeks) {
      const weekStart = mondayUtc(new Date());
      weekStart.setUTCDate(weekStart.getUTCDate() - 7 * inspectionWeeks);
      const nextWeek = weekStart.getTime() + 7 * 86400000;
      // Inspect only the current reader's visible portfolio. A missing observation
      // is never treated as zero, or silently filled from an earlier period.
      for (let start = 0; start < rows.length; start += 1000) {
        const batch = rows.slice(start, start + 1000);
        const ids = batch.flatMap(row => typeof row.id === 'string' ? [row.id] : []);
        const previous = await prisma.dealWeeklySnapshot.findMany({
          where: { tenantId: jwt.tenantId, weekStart, dealId: { in: ids } },
          select: { dealId: true, ownerAtCapture: true, observedAt: true, stageId: true, amount: true,
            currency: true, probability: true, expectedCloseDate: true, status: true },
        });
        const byDeal = new Map(previous.map(item => [item.dealId, item]));
        for (const row of batch) {
          const observation = byDeal.get(String(row.id));
          // Conservative lower bound. Records created during the comparison
          // week might have preceded that week's first successful capture.
          if (!observation && row.createdAt instanceof Date &&
              row.createdAt.getTime() >= nextWeek && row.createdAt.getTime() <= Date.now()) {
            row.createdAfterWeek = true;
          }
          if (observation?.ownerAtCapture && typeof row.ownerId === 'string') {
            row.ownerChanged = observation.ownerAtCapture !== row.ownerId;
          }
          row.baseline = observation ? Object.fromEntries(Object.entries(observation)
            .filter(([key]) => key !== 'ownerAtCapture' && (key === 'observedAt' || Object.hasOwn(row, key)))) : null;
        }
      }
    }
    return { rows, totals };
  }

  const attachments = createAttachmentsService(prisma);
  const quoteProjections = createQuoteProjectionsService(prisma);
  const salesRecords = createSalesRecordsUseCase({
    leads: {
      create: async () => undefined,
      get: async () => ({}),
      update: async () => undefined,
      archive: async () => undefined,
      restore: async () => undefined,
      convert: async () => undefined,
      findDuplicates: async () => [],
    },
    deals: {
      create: (tenantId, data, actor) => deals.createDeal(tenantId, data as never, actor),
      get: (tenantId, id) => deals.getDealById(tenantId, id) as Promise<Record<string, unknown>>,
      update: (tenantId, id, data, actor, roles, ifMatch) => deals.updateDeal(tenantId, id, data as never, actor, roles, ifMatch),
      archive: (tenantId, id, deletedBy, deletedByName) => deals.deleteDeal(tenantId, id, deletedBy, deletedByName),
      restore: (tenantId, id) => deals.restoreDeal(tenantId, id),
      moveStage: (tenantId, id, stageId, loss) => deals.moveDealToStage(tenantId, id, stageId, loss),
      markWon: (tenantId, id) => deals.markDealWon(tenantId, id),
      markLost: (tenantId, id, reason, detail) => deals.markDealLost(tenantId, id, reason, detail),
    },
    repositories: {
      lead: prisma.lead as never,
      deal: prisma.deal as never,
    },
    recycle: async (input) => {
      // Internal route with the mesh credential; see fileRecycleItem. The user
      // route this replaced requires a JWT, so the shared secret was 401'd on
      // every archive and the caller's catch made the failure look like success.
      await fileRecycleItem(input);
    },
  });

  function engineContextFromJwt(requestId: string, jwt: JwtPayload): EngineContext {
    return {
      audit: {
        actor: {
          userId: jwt.sub,
          tenantId: jwt.tenantId,
          email: jwt.email,
          roles: jwt.roles ?? [],
          permissions: jwt.permissions ?? [],
        },
        requestId,
        correlationId: requestId,
        source: 'api',
      },
      now: new Date(),
    };
  }

  await app.register(
    async (r) => {
      // Writes return deal DTOs too. Never bypass the caller's current read policy on these responses.
      r.addHook('preSerialization', async (request, reply, payload) => {
        if (reply.statusCode >= 400 || !payload) return payload;
        const jwt = request.user as JwtPayload;
        const data = (payload as {data?: Record<string, unknown>}).data;
        // Every shape containing a linked contact uses the same sharing and
        // field checks, including a single link and a mutation response.
        if (data && typeof data === 'object') {
          type Link = { contactId: string; contact: { id: string; ownerId: string; territoryId: string | null } };
          const links: Link[] = Array.isArray(data) ? data.filter(item => item?.contact?.id) :
            Array.isArray(data.contacts) ? data.contacts : data.contact ? [data as unknown as Link] : [];
          if (links.length) {
            const readable = checkPermission(jwt.permissions ?? [], PERMISSIONS.CONTACTS.READ)
              ? await filterReadableRecords(prisma, jwt.tenantId, jwt, 'contact', links.map(link => link.contact),
                  await resolveSubordinateIds(jwt, request.headers.authorization)) : [];
            const ids = new Set(readable.map(row => row.id));
            const hidden = await getReadBlockedFields(prisma, jwt.tenantId, 'contact', jwt.roles ?? []);
            for (const link of links) {
              if (!ids.has(link.contactId)) Reflect.deleteProperty(link, 'contact');
              else for (const key of hidden) Reflect.deleteProperty(link.contact, key);
            }
            if (Array.isArray(data)) (payload as {data: unknown}).data = data.filter(row => !links.includes(row) || ids.has(row.contactId));
            else if (Array.isArray(data.contacts)) data.contacts = links.filter(row => ids.has(row.contactId));
          }
        }
        if (request.method === 'GET') return payload;
        if (data && typeof data === 'object' && 'pipelineId' in data) {
          const hidden = await getReadBlockedFields(prisma, jwt.tenantId, 'deal', jwt.roles ?? []);
          for (const key of hidden) delete data[key];
        }
        return payload;
      });
      // ─── EXECUTIVE SUMMARY (authorized deals, one currency at a time) ────
      r.get(
        '/deals/executive-summary',
        { preHandler: requirePermission(PERMISSIONS.DEALS.READ) },
        async (request, reply) => {
          const jwt = request.user as JwtPayload;
          const tenantId = jwt.tenantId;
          const now = new Date();
          const snapshot = await salesSnapshot(jwt, request.headers.authorization);
          const requested = (request.query as { currency?: string }).currency;
          const currencies = [...new Set(snapshot.rows.map(row => String(row.currency ?? '')).filter(c => /^[A-Z]{3}$/.test(c)))].sort();
          if (requested && !currencies.includes(requested)) {
            if (!/^[A-Z]{3}$/.test(requested)) return reply.code(400).send({ success: false, error: 'Unknown currency' });
            // A workspace can use a base currency before its first deal in that unit.
            currencies.push(requested);
          }
          const currency = requested || currencies[0] || null;
          const recentDeals = snapshot.rows.filter(row => row.currency === currency);
          if (recentDeals.some(row => row.amount == null || !Number.isFinite(Number(row.amount)))) {
            return reply.code(403).send({ success: false, error: 'Deal amounts unavailable' });
          }
          const open = recentDeals.filter(row => row.status === 'OPEN');
          const won = recentDeals.filter(row => row.status === 'WON');
          const dealsOpen = open.length;
          const dealsWon = won.length;
          const dealsLost = recentDeals.filter(row => row.status === 'LOST').length;
          const dealsTotal = recentDeals.length;
          const sum = (rows: typeof open) => rows.reduce((total, row) => total.plus(String(row.amount)), new Prisma.Decimal(0));
          const pipeline = sum(open);
          const totalRevenue = sum(won);
          const decided = dealsWon + dealsLost;
          const winRate = decided ? Number(((dealsWon / decided) * 100).toFixed(1)) : 0;
          const avgDealSize = dealsWon ? totalRevenue.dividedBy(dealsWon).toDecimalPlaces(['KWD','BHD','OMR','JOD','TND'].includes(currency ?? '') ? 3 : 2).toNumber() : 0;
          const stages = await prisma.stage.findMany({ where: { tenantId }, select: { id: true, name: true } });
          const pipelineByStage = stages.flatMap(stage => {
            const rows = open.filter(row => row.stageId === stage.id);
            return rows.length ? [{ stageId: stage.id, name: stage.name, value: sum(rows).toNumber(), count: rows.length }] : [];
          }).sort((a, b) => b.value - a.value);

          const monthLabels = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
          const buckets = Array.from({ length: 6 }, (_, i) => {
            const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 5 + i, 1));
            return {
              key: `${d.getUTCFullYear()}-${d.getUTCMonth()}`,
              month: monthLabels[d.getUTCMonth()] ?? '',
              revenue: new Prisma.Decimal(0),
              won: 0,
              total: 0,
              open: 0,
            };
          });
          const bucketByKey = new Map(buckets.map((b) => [b.key, b]));

          for (const d of recentDeals) {
            const created = new Date(String(d.createdAt));
            const createdBucket = bucketByKey.get(`${created.getUTCFullYear()}-${created.getUTCMonth()}`);
            if (createdBucket) {
              if (d.status === 'OPEN') createdBucket.open += 1;
            }
            if ((d.status === 'WON' || d.status === 'LOST') && d.actualCloseDate) {
              const closed = new Date(String(d.actualCloseDate));
              const closedBucket = bucketByKey.get(`${closed.getUTCFullYear()}-${closed.getUTCMonth()}`);
              if (closedBucket) {
                closedBucket.total += 1;
                if (d.status !== 'WON') continue;
                closedBucket.won += 1;
                closedBucket.revenue = closedBucket.revenue.plus(String(d.amount));
              }
            }
          }

          const pctDelta = (cur: number, prev: number) =>
            prev === 0 ? 0 : Number((((cur - prev) / prev) * 100).toFixed(1));
          const curM = buckets[5]!;
          const prevM = buckets[4]!;
          const curWinRate = curM.total > 0 ? (curM.won / curM.total) * 100 : 0;
          const prevWinRate = prevM.total > 0 ? (prevM.won / prevM.total) * 100 : 0;
          const curAvg = curM.won > 0 ? curM.revenue.dividedBy(curM.won).toNumber() : 0;
          const prevAvg = prevM.won > 0 ? prevM.revenue.dividedBy(prevM.won).toNumber() : 0;

          return reply.send({
            success: true,
            data: {
              tenantId,
              pipeline: pipeline.toNumber(),
              totalRevenue: totalRevenue.toNumber(),
              revenueThisMonth: curM.revenue.toNumber(),
              dealsOpen,
              dealsWon,
              dealsLost,
              dealsTotal,
              dealsWonThisMonth: curM.won,
              winRate,
              avgDealSize,
              currency,
              currencies,
              pipelineByStage,
              revenueByMonth: buckets.map(({ month, revenue }) => ({ month, revenue: revenue.toNumber() })),
              deltas: {
                revenue: pctDelta(curM.revenue.toNumber(), prevM.revenue.toNumber()),
                winRate: pctDelta(curWinRate, prevWinRate),
                activeDeals: pctDelta(curM.open, prevM.open),
                avgDealSize: pctDelta(curAvg, prevAvg),
              },
            },
          });
        }
      );

      // ─── LIST ───────────────────────────────────────────────────────────
      r.get(
        '/deals',
        { preHandler: requirePermission(PERMISSIONS.DEALS.READ) },
        async (request, reply) => {
          const parsed = DealListQuerySchema.extend({
            forecastPeriod: z.string().regex(/^\d{4}(?:-Q[1-4]|-(?:0[1-9]|1[0-2]))?$/).optional(),
          }).safeParse(request.query);
          if (!parsed.success) {
            throw new ValidationError('Invalid query', parsed.error.flatten());
          }
          const jwt = request.user as JwtPayload;
          const q = parsed.data;
          if (q.minAmount != null || q.maxAmount != null || q.sortBy === 'amount') {
            const hidden = await getReadBlockedFields(prisma,jwt.tenantId,'deal',jwt.roles ?? []);
            if (hidden.has('amount')) return reply.code(403).send({success:false,error:'Deal amounts unavailable'});
          }
          // Record-level sharing: a list filtered by a parent record the caller
          // cannot read is the same leak as the tab, expressed as a list.
          const denied = await parentSharingRefusal(prisma, jwt, request.id, [['account', q.accountId]], request.headers.authorization);
          if (denied) return reply.code(denied.status).send(denied.body);
          // Complete dashboard source. Reuse ownership, field masking and sharing
          // from the normal register before including any record in an aggregate.
          const snapshotQuery = request.query as { view?: string; projection?: string; weeks?: string };
          const { timeZone, workingDays } = salesCalendar(jwt.tenantId);
          const calendar = { timeZone, workingDays };
          if (snapshotQuery.view === 'salesSnapshot') {
            const snapshot = await salesSnapshot(jwt, request.headers.authorization,
              snapshotQuery.projection === 'report',
              snapshotQuery.projection === 'inspection'
                ? (snapshotQuery.weeks === '4' ? 4 : 1) : undefined,
              snapshotQuery.projection === 'dashboard');
            const { rows, totals } = snapshot;
            return reply.send({ success: true, data: {
              calendar, data: rows, total: rows.length, page: 1, limit: rows.length, totalPages: 1,
              hasNextPage: false, hasPrevPage: false, openTotals: Object.fromEntries([...totals].map(([key, value]) => [key, value.toNumber()])),
            } });
          }
          const access = await buildReadAccessContext(jwt, 'deal', request.headers.authorization, prisma);
          const result = await deals.listDeals(jwt.tenantId, {
            ...(q.forecastPeriod ? { forecastWindow: resolveForecastWindow(q.forecastPeriod) } : {}),
            pipelineId: q.pipelineId,
            stageId: q.stageId,
            ownerId: q.ownerId,
            accountId: q.accountId,
            status: q.status,
            search: q.search,
            minAmount: q.minAmount,
            maxAmount: q.maxAmount,
            isRenewal: q.isRenewal,
            contractEndBefore: q.contractEndBefore,
            includeDeleted: q.includeDeleted,
          }, {
            page: q.page,
            limit: q.limit,
            sortBy: q.sortBy as import('../services/deals.service.js').DealListPagination['sortBy'],
            sortDir: q.sortDir,
          }, { ...access, reader: jwt, subordinates: access.teamIds ?? await resolveSubordinateIds(jwt, request.headers.authorization) });
          // Record-level sharing (fail-closed): drop rows the caller cannot read.
          const filtered = await filterReadableRecords(
            prisma,
            jwt.tenantId,
            jwt,
            'deal',
            result.data as unknown as Record<string, unknown>[],
            access.teamIds ?? await resolveSubordinateIds(jwt, request.headers.authorization)
          );
          return reply.send({ success: true, data: { ...result, calendar, data: filtered } });
        }
      );

      // ─── CREATE ─────────────────────────────────────────────────────────
      r.post(
        '/deals',
        { preHandler: requirePermission(PERMISSIONS.DEALS.CREATE) },
        async (request, reply) => {
          const parsed = renewalDealSchema.safeParse(request.body);
          if (!parsed.success) {
            throw new ValidationError('Invalid body', parsed.error.flatten());
          }
          const jwt = request.user as JwtPayload;
          await checkLegacyRenewal(prisma, request, parsed.data.accountId, parsed.data.ownerId);
          await requireEditableInput(prisma, jwt.tenantId, 'deal', jwt.roles ?? [], request.body);
          // Assignment Rules (opt-in): when the caller did NOT explicitly supply
          // an ownerId and an active rule assigns one, auto-assign. An explicitly
          // supplied ownerId is never overridden.
          const createData = parsed.data as Record<string, unknown>;
          if (!await eligibleLeadOwner(parsed.data.ownerId, jwt.sub, request.headers.authorization, 'forDeal')) {
            throw new ValidationError('Choose an active owner with deal access.');
          }
          const explicitOwner = Boolean((request.body as Record<string, unknown> | undefined)?.ownerId);
          if (!explicitOwner) {
            const assignee = await resolveAssignee(prisma, jwt.tenantId, 'deal', createData);
            if (assignee) createData.ownerId = assignee;
          }
          const { statusCode, body } = await withIdempotency(prisma, request, jwt.tenantId, async () => {
            const deal = await salesRecords.create(engineContextFromJwt(request.id, jwt), {
              entityType: 'deal',
              data: createData,
            });
            return { statusCode: 201, body: { success: true, data: deal } };
          });
          return reply.code(statusCode).send(body);
        }
      );

      // ─── TIMELINE ───────────────────────────────────────────────────────
      r.get(
        '/deals/:id/attachments',
        { preHandler: requirePermission(PERMISSIONS.DEALS.READ) },
        async (request, reply) => {
          const { id } = IdParamSchema.parse(request.params);
          const q = PaginationSchema.parse(request.query);
          const jwt = request.user as JwtPayload;
          const data = await attachments.listAttachments(jwt.tenantId, 'deal', id, { page: q.page, limit: q.limit });
          return reply.send({ success: true, data });
        }
      );

      r.get(
        '/deals/:id/documents',
        { preHandler: requirePermission(PERMISSIONS.DEALS.READ) },
        async (request, reply) => {
          const { id } = IdParamSchema.parse(request.params);
          const q = PaginationSchema.parse(request.query);
          const jwt = request.user as JwtPayload;
          const data = await attachments.listAttachments(jwt.tenantId, 'deal', id, { page: q.page, limit: q.limit });
          return reply.send({ success: true, data });
        }
      );

      r.post(
        '/deals/:id/attachments',
        { preHandler: requirePermission(PERMISSIONS.DEALS.UPDATE) },
        async (request, reply) => {
          const { id } = IdParamSchema.parse(request.params);
          const body = AttachmentBodySchema.parse(request.body);
          const jwt = request.user as JwtPayload;
          const storageKey = body.storageKey ?? (await uploadToStorage({
            fileName: body.fileName,
            mimeType: body.mimeType,
            contentBase64: body.contentBase64,
            tenantId: jwt.tenantId,
            entityType: 'DEAL',
            entityId: id,
            uploadedBy: jwt.sub,
          }));
          const data = await attachments.createAttachment(
            jwt.tenantId,
            'deal',
            id,
            {
              fileName: body.fileName,
              fileSize: body.fileSize,
              mimeType: body.mimeType,
              storageKey,
            },
            jwt.sub
          );
          return reply.code(201).send({ success: true, data });
        }
      );

      r.post(
        '/deals/:id/documents',
        { preHandler: requirePermission(PERMISSIONS.DEALS.UPDATE) },
        async (request, reply) => {
          const { id } = IdParamSchema.parse(request.params);
          const body = AttachmentBodySchema.parse(request.body);
          const jwt = request.user as JwtPayload;
          const storageKey = body.storageKey ?? (await uploadToStorage({
            fileName: body.fileName,
            mimeType: body.mimeType,
            contentBase64: body.contentBase64,
            tenantId: jwt.tenantId,
            entityType: 'DEAL',
            entityId: id,
            uploadedBy: jwt.sub,
          }));
          const data = await attachments.createAttachment(
            jwt.tenantId,
            'deal',
            id,
            {
              fileName: body.fileName,
              fileSize: body.fileSize,
              mimeType: body.mimeType,
              storageKey,
            },
            jwt.sub
          );
          return reply.code(201).send({ success: true, data });
        }
      );

      r.get(
        '/deals/:id/field-history',
        { preHandler: requirePermission(PERMISSIONS.DEALS.READ) },
        async (request, reply) => {
          const { id } = IdParamSchema.parse(request.params);
          const jwt = request.user as JwtPayload;
          const access = await buildReadAccessContext(jwt, 'deal', request.headers.authorization, prisma);
          const current = await deals.getDealById(jwt.tenantId, id, access);
          if ((request.query as { view?: string }).view === 'weekly') {
            const rows = await prisma.dealWeeklySnapshot.findMany({
              where: {tenantId: jwt.tenantId, dealId: id}, orderBy: { weekStart: 'desc' }, take: 53,
              select: { weekStart:true, observedAt:true, stageName:true, amount:true, currency:true, expectedCloseDate:true },
            });
            // Only return values visible on the current scoped deal.
            const data = rows.map(row => ({
              observedAt: row.observedAt, weekStart: row.weekStart,
              stageName: current.stageId ? row.stageName : null,
              amount: current.amount != null ? row.amount : null,
              currency: current.currency ? row.currency : null,
              expectedCloseDate: current.expectedCloseDate ? row.expectedCloseDate : null,
            }));
            return reply.send({ success:true, data });
          }
          const data = await getFieldHistory(prisma, jwt.tenantId, 'deal', id, undefined, jwt.roles ?? []);
          return reply.send({ success: true, data });
        }
      );

      r.get(
        '/deals/:id/audit',
        { preHandler: requirePermission(PERMISSIONS.DEALS.READ) },
        async (request, reply) => {
          const { id } = IdParamSchema.parse(request.params);
          const jwt = request.user as JwtPayload;
          await deals.getDealById(jwt.tenantId, id);
          const [fieldChanges, attachmentsRows] = await Promise.all([
            getFieldHistory(prisma, jwt.tenantId, 'deal', id, undefined, jwt.roles ?? []),
            prisma.attachment.findMany({
              where: { tenantId: jwt.tenantId, module: 'deal', recordId: id },
              orderBy: { createdAt: 'desc' },
              take: 50,
            }),
          ]);
          const data = [
            ...fieldChanges.map((item) => ({
              id: item.id,
              type: 'field.changed',
              actorId: item.changedBy,
              actorName: item.changedByName,
              description: `${item.fieldName} changed`,
              createdAt: item.changedAt,
              metadata: item,
            })),
            ...attachmentsRows.map((item) => ({
              id: item.id,
              type: 'document.attached',
              actorId: item.uploadedBy,
              actorName: null,
              description: `${item.fileName} attached`,
              createdAt: item.createdAt,
              metadata: item,
            })),
          ].sort((left, right) => new Date(right.createdAt).getTime() - new Date(left.createdAt).getTime());
          return reply.send({ success: true, data });
        }
      );

      r.get(
        '/deals/:id/outbox',
        { preHandler: requirePermission(PERMISSIONS.DEALS.READ) },
        async (request, reply) => {
          const { id } = IdParamSchema.parse(request.params);
          const jwt = request.user as JwtPayload;
          await deals.getDealById(jwt.tenantId, id);
          // Never expose internal event payloads, including historical deal values.
          const data = await prisma.outboxMessage.findMany({
            select: { id:true, eventType:true, status:true, createdAt:true },
            where: {
              tenantId: jwt.tenantId,
              OR: [
                { aggregateId: id },
                { payload: { path: ['payload', 'dealId'], equals: id } },
              ],
            },
            orderBy: { createdAt: 'desc' },
            take: 100,
          });
          return reply.send({ success: true, data:data.map(row => ({...row,type:row.eventType})) });
        }
      );

      r.delete(
        '/deals/:id/attachments/:attachmentId',
        { preHandler: requirePermission(PERMISSIONS.DEALS.UPDATE) },
        async (request, reply) => {
          const p = AttachmentIdParamSchema.parse(request.params);
          const jwt = request.user as JwtPayload;
          const data = await attachments.deleteAttachment(jwt.tenantId, p.attachmentId);
          if (!data) return reply.code(404).send({ success: false, error: { code: 'NOT_FOUND', message: 'Attachment not found', requestId: request.id } });
          return reply.send({ success: true, data });
        }
      );

      r.patch(
        '/deals/mass-update',
        { preHandler: requirePermission(PERMISSIONS.DEALS.UPDATE) },
        async (request, reply) => {
          const body = DealMassUpdateSchema.parse(request.body);
          const jwt = request.user as JwtPayload;
          // Data-governance guard (opt-in): skip locked/sharing-restricted records.
          const { allowed, skipped } = await partitionWritableRecords(prisma, jwt, 'deal', body.ids, request.headers.authorization);
          const data = allowed.length
            ? await salesRecords.massUpdate(engineContextFromJwt(request.id, jwt), {
                entityType: 'deal',
                ids: allowed,
                data: body.data,
              })
            : { count: 0 };
          return reply.send({ success: true, data: { ...data, skipped } });
        }
      );

      r.delete(
        '/deals/mass-delete',
        { preHandler: requirePermission(PERMISSIONS.DEALS.DELETE) },
        async (request, reply) => {
          const body = MassIdsSchema.parse(request.body);
          const jwt = request.user as JwtPayload;
          // Data-governance guard (opt-in): skip locked/sharing-restricted records.
          const { allowed, skipped } = await partitionWritableRecords(prisma, jwt, 'deal', body.ids, request.headers.authorization);
          const data = allowed.length
            ? await salesRecords.massArchive(engineContextFromJwt(request.id, jwt), {
                entityType: 'deal',
                ids: allowed,
              })
            : { count: 0 };
          return reply.send({ success: true, data: { ...data, skipped } });
        }
      );

      r.get(
        '/deals/:id/timeline',
        { preHandler: requirePermission(PERMISSIONS.DEALS.READ) },
        async (request, reply) => {
          const { id } = IdParamSchema.parse(request.params);
          const q = PaginationSchema.parse(request.query);
          const jwt = request.user as JwtPayload;
          const result = await deals.getDealTimeline(jwt.tenantId, id, {
            page: q.page,
            limit: q.limit,
          });
          const hidden = await getReadBlockedFields(prisma,jwt.tenantId,'deal',jwt.roles);
          if (hidden.has('amount')) {
            // Free text and provider metadata can both contain historic values.
            result.data = result.data.map(item=>({...item,title:item.type==='NOTE'?'Note':'Activity',
              description:undefined,metadata:undefined}));
          }
          return reply.send({ success: true, data: result });
        }
      );

      // ─── CONTACTS — list ────────────────────────────────────────────────
      r.get(
        '/deals/:id/contacts',
        { preHandler: requirePermission(PERMISSIONS.DEALS.READ) },
        async (request, reply) => {
          const { id } = IdParamSchema.parse(request.params);
          const jwt = request.user as JwtPayload;
          const access = await buildReadAccessContext(jwt, 'deal', request.headers.authorization, prisma);
          const deal = await deals.getDealById(jwt.tenantId, id, access);
          if (!deal || !await canAccessRecord(prisma, jwt.tenantId, jwt, 'deal', deal as unknown as Record<string, unknown>, 'read',
            await resolveSubordinateIds(jwt, request.headers.authorization))) {
            return reply.code(403).send({success:false, error:{code:'FORBIDDEN',message:'Deal unavailable'}});
          }
          const rows = await deals.listDealContacts(jwt.tenantId, id);
          return reply.send({ success: true, data: rows });
        }
      );

      // ─── CONTACTS — add ─────────────────────────────────────────────────
      r.post(
        '/deals/:id/contacts',
        { preHandler: requirePermission(PERMISSIONS.DEALS.UPDATE) },
        async (request, reply) => {
          const { id } = IdParamSchema.parse(request.params);
          const parsed = AddDealContactSchema.safeParse(request.body);
          if (!parsed.success) {
            throw new ValidationError('Invalid body', parsed.error.flatten());
          }
          const jwt = request.user as JwtPayload;
          const { contactId, role, isPrimary } = parsed.data;
          const link = await deals.addContactToDeal(
            jwt.tenantId,
            id,
            contactId,
            role,
            isPrimary
          );
          return reply.code(201).send({ success: true, data: link });
        }
      );

      // ─── CONTACTS — remove ──────────────────────────────────────────────
      r.delete(
        '/deals/:id/contacts/:contactId',
        { preHandler: requirePermission(PERMISSIONS.DEALS.UPDATE) },
        async (request, reply) => {
          const { id, contactId } = DealContactParamsSchema.parse(
            request.params
          );
          const jwt = request.user as JwtPayload;
          await deals.removeContactFromDeal(jwt.tenantId, id, contactId);
          return reply.send({
            success: true,
            data: { dealId: id, contactId, removed: true },
          });
        }
      );

      // ─── QUOTES (finance quote-projection read-model) ───────────────────
      // Reads the local crm-service QuoteProjection read-model (migrated from
      // deals-service). No HTTP hop — direct Prisma via the projections service.
      // Both paths share the same handler: `/deals/:id/quotes` (existing web
      // contract) and `/deals/:id/quote-projections` (canonical shape).
      for (const quotesPath of ['/deals/:id/quotes', '/deals/:id/quote-projections'] as const) {
        r.get(
          quotesPath,
          { preHandler: requirePermission(PERMISSIONS.DEALS.READ) },
          async (request, reply) => {
            const { id } = IdParamSchema.parse(request.params);
            const q = PaginationSchema.parse(request.query);
            const jwt = request.user as JwtPayload;
            const data = await quoteProjections.listByDeal(jwt.tenantId, id, {
              page: q.page,
              limit: q.limit,
            });
            return reply.send({ success: true, data });
          }
        );
      }

      // ─── SCORING INSIGHTS (deterministic signals — no AI) ───────────────
      r.get(
        '/deals/:id/scoring-insights',
        { preHandler: requirePermission(PERMISSIONS.DEALS.READ) },
        async (request, reply) => {
          const { id } = IdParamSchema.parse(request.params);
          const jwt = request.user as JwtPayload;
          // Scoring reads sensitive deal signals and can persist a prediction.
          // Authorize the record before running the model, just as for the snapshot.
          const access = await buildReadAccessContext(jwt, 'deal', request.headers.authorization, prisma);
          const row = await prisma.deal.findFirst({
            where: { ...access.ownershipWhere, tenantId: jwt.tenantId, id, deletedAt: null },
          });
          if (!row || !(await canAccessRecord(prisma, jwt.tenantId, jwt, 'deal',
            row as unknown as Record<string, unknown>, 'read',
            await resolveSubordinateIds(jwt, request.headers.authorization)))) {
            return reply.code(403).send({ success: false, error: { code: 'FORBIDDEN', message: 'Deal unavailable', requestId: request.id } });
          }
          const blocked = await getReadBlockedFields(prisma, jwt.tenantId, 'deal', access.roles);
          if (blocked.has('amount')) {
            return reply.send({ success: true, data: null });
          }
          const data = await deals.getDealScoringInsights(jwt.tenantId, id);
          return reply.send({ success: true, data });
        }
      );

      // ─── STAGE MOVE ─────────────────────────────────────────────────────
      r.patch(
        '/deals/:id/stage',
        { preHandler: requirePermission(PERMISSIONS.DEALS.UPDATE) },
        async (request, reply) => {
          const { id } = IdParamSchema.parse(request.params);
          const parsed = MoveDealStageSchema.extend({ loss: MarkDealLostSchema.optional() }).safeParse(request.body);
          if (!parsed.success) {
            throw new ValidationError('Invalid body', parsed.error.flatten());
          }
          const jwt = request.user as JwtPayload;
          const deal = await salesRecords.moveDealStage(engineContextFromJwt(request.id, jwt), {
            dealId: id,
            stageId: parsed.data.stageId,
            loss: parsed.data.loss,
          });
          return reply.send({ success: true, data: deal });
        }
      );

      // ─── MEDDIC UPDATE ──────────────────────────────────────────────────
      r.patch(
        '/deals/:id/meddic',
        { preHandler: requirePermission(PERMISSIONS.DEALS.UPDATE) },
        async (request, reply) => {
          const { id } = IdParamSchema.parse(request.params);
          const parsed = MeddicicDataSchema.safeParse(request.body);
          if (!parsed.success) {
            throw new ValidationError('Invalid body', parsed.error.flatten());
          }
          const jwt = request.user as JwtPayload;
          const deal = await deals.updateMeddic(
            jwt.tenantId,
            id,
            parsed.data
          );
          return reply.send({ success: true, data: deal });
        }
      );

      // ─── WON ────────────────────────────────────────────────────────────
      r.post('/deals/:id/compliance-approval', {preHandler:requirePermission(PERMISSIONS.DEALS.WIN)},
        async (request, reply) => {
          const {id} = IdParamSchema.parse(request.params);
          const jwt = request.user as JwtPayload;
          if (!jwt.roles.some(role => ['SALES_MANAGER','ADMIN','SUPER_ADMIN'].includes(role))) {
            return reply.code(403).send({success:false,error:{message:'Manager access required.'}});
          }
          const guard = await guardRecordWrite(prisma, jwt, 'deal', id, request.headers.authorization);
          if (!guard.ok) return reply.code(guard.status).send({success:false,error:{message:guard.message}});
          const hidden = await getReadBlockedFields(prisma,jwt.tenantId,'deal',jwt.roles);
          if (hidden.has('amount')) return reply.code(403).send({success:false,error:{message:'Deal value access required.'}});
          const body = z.object({
            evidence:z.string().trim().max(1500).url().refine(v=>v.startsWith('https://')),
            reason:z.string().trim().min(10).max(1000), updatedAt:z.string().datetime(),
          }).parse(request.body);
          const deal = await prisma.deal.findFirst({where:{id,tenantId:jwt.tenantId,deletedAt:null},include:{pipeline:true}});
          if (!deal || !regulated(deal.pipeline) || deal.status !== 'OPEN' || deal.ownerId === jwt.sub ||
              deal.updatedAt.toISOString() !== body.updatedAt) {
            return reply.code(409).send({success:false,error:{message:'Refresh and review an open regulated deal owned by someone else.'}});
          }
          const approval = await prisma.$transaction(async tx => {
            const receipt = await tx.fieldChangeLog.create({
              data:{...reviewKey(deal),changedBy:jwt.sub,
                newValue:JSON.stringify({reason:body.reason,evidence:body.evidence})},
              select:{id:true,changedAt:true},
            });
            if (deal.ownerId) await tx.outboxMessage.create({data:{
              tenantId: jwt.tenantId, topic: TOPICS.NOTIFICATIONS, eventType: 'notification.requested',
              aggregateId: receipt.id, key: deal.id,
              headers: { tenantId: jwt.tenantId, source:'crm-service', eventType:'notification.requested' },
              payload: { channel:'in_app', recipientId:deal.ownerId, notificationType:'deal.approved',
                title:'Compliance review recorded', body:'Open the deal to check its latest approval status.',
                entityType:'deal', entityId:deal.id, actionUrl:'/deals/' + deal.id },
            }});
            return receipt;
          });
          return reply.code(201).send({success:true,data:approval});
        });
      r.post(
        '/deals/:id/won',
        { preHandler: requirePermission(PERMISSIONS.DEALS.WIN) },
        async (request, reply) => {
          const { id } = IdParamSchema.parse(request.params);
          const jwt = request.user as JwtPayload;
          const deal = await salesRecords.markDealWon(engineContextFromJwt(request.id, jwt), { dealId: id });
          return reply.send({ success: true, data: deal });
        }
      );

      // ─── LOST ───────────────────────────────────────────────────────────
      r.post(
        '/deals/:id/lost',
        { preHandler: requirePermission(PERMISSIONS.DEALS.WIN) },
        async (request, reply) => {
          const { id } = IdParamSchema.parse(request.params);
          const parsed = MarkDealLostSchema.safeParse(request.body);
          if (!parsed.success) {
            throw new ValidationError('Invalid body', parsed.error.flatten());
          }
          const jwt = request.user as JwtPayload;
          const deal = await salesRecords.markDealLost(engineContextFromJwt(request.id, jwt), {
            dealId: id,
            reason: parsed.data.reason,
            detail: parsed.data.detail,
          });
          return reply.send({ success: true, data: deal });
        }
      );

      // ─── DETAIL ─────────────────────────────────────────────────────────
      r.get(
        '/deals/:id',
        { preHandler: requirePermission(PERMISSIONS.DEALS.READ) },
        async (request, reply) => {
          const { id } = IdParamSchema.parse(request.params);
          const jwt = request.user as JwtPayload;
          const access = await buildReadAccessContext(jwt, 'deal', request.headers.authorization, prisma);
          const deal = await deals.getDealById(jwt.tenantId, id, access);
          // Record-level sharing (fail-closed): deny read if not accessible.
          if (deal) {
            const allowed = await canAccessRecord(
              prisma, jwt.tenantId, jwt, 'deal',
              deal as unknown as Record<string, unknown>, 'read',
              await resolveSubordinateIds(jwt, request.headers.authorization)
            );
            if (!allowed) {
              return reply.code(403).send({ success: false, error: { code: 'FORBIDDEN', message: 'You do not have read access to this record', requestId: request.id } });
            }
          }
          if (deal && regulated(deal.pipeline)) {
            const review = await prisma.fieldChangeLog.findFirst({
              where: deal.status === 'OPEN' ? reviewKey(deal) : {
                tenantId: jwt.tenantId, objectId: deal.id, objectType: 'regulatedDealReview', fieldName: 'approval',
              }, orderBy:{changedAt:'desc'},select:{changedAt:true,changedBy:true,newValue:true},
            });
            const approvedAt = review && review.changedBy !== deal.ownerId ? review.changedAt : null;
            let evidence: string | undefined;
            if (approvedAt && deal.amount != null && review?.newValue) {
              try {
                const url = new URL(JSON.parse(String(review.newValue)).evidence);
                if (url.protocol === 'https:' && !url.username && !url.password) evidence = url.href;
              } catch { /* Older reviews may contain only a timestamp. */ }
            }
            return reply.send({success:true,data:{...deal,regulatoryReview:{
              approvedAt, approvedBy: approvedAt ? review?.changedBy : undefined, evidence,
            }}});
          }
          return reply.send({ success: true, data: deal });
        }
      );

      // ─── UPDATE ─────────────────────────────────────────────────────────
      r.patch(
        '/deals/:id',
        { preHandler: requirePermission(PERMISSIONS.DEALS.UPDATE) },
        async (request, reply) => {
          const { id } = IdParamSchema.parse(request.params);
          const parsed = RecordDealPatch.safeParse(request.body);
          if (!parsed.success) {
            throw new ValidationError('Invalid body', parsed.error.flatten());
          }
          const jwt = request.user as JwtPayload;
          await requireEditableInput(prisma, jwt.tenantId, 'deal', jwt.roles ?? [], request.body);
          // Data-governance guard (opt-in): record lock (423) → sharing write (403).
          const guard = await guardRecordWrite(prisma, jwt, 'deal', id, request.headers.authorization);
          if (!guard.ok) {
            return reply.code(guard.status).send({ success: false, error: { code: guard.code, message: guard.message, requestId: request.id } });
          }
          if (parsed.data.ownerId) {
            const current = await prisma.deal.findFirst({where:{tenantId:jwt.tenantId,id,deletedAt:null}, select:{ownerId:true}});
            if (current?.ownerId !== parsed.data.ownerId &&
                !await eligibleLeadOwner(parsed.data.ownerId, jwt.sub, request.headers.authorization, 'forDeal')) {
              throw new ValidationError('Choose an active owner with deal access.');
            }
          }
          // Maker-checker: if a review process gates any edited field, divert the
          // whole change into a PendingChange and return 202 instead of writing.
          const review = await interceptForReview(prisma, {
            ifMatch: request.headers['if-match'],
            tenantId: jwt.tenantId,
            module: 'deal',
            recordId: id,
            changes: parsed.data as Record<string, unknown>,
            submittedById: jwt.sub,
          });
          if (review) {
            return reply.code(202).send({ success: true, pendingChangeId: review.pendingChangeId, requiresReview: true });
          }
          const deal = await salesRecords.update(engineContextFromJwt(request.id, jwt), {
            ifMatch: request.headers['if-match'],
            entityType: 'deal',
            id,
            data: parsed.data as Record<string, unknown>,
          });
          return reply.send({ success: true, data: deal });
        }
      );

      r.post(
        '/deals/:id/clone',
        { preHandler: requirePermission(PERMISSIONS.DEALS.CREATE) },
        async (request, reply) => {
          const { id } = IdParamSchema.parse(request.params);
          const Body = z.object({ name: z.string().max(200).optional() });
          const parsed = Body.safeParse(request.body ?? {});
          if (!parsed.success) {
            throw new ValidationError('Invalid body', parsed.error.flatten());
          }
          const jwt = request.user as JwtPayload;
          const deal = await deals.cloneDeal(jwt.tenantId, id, parsed.data.name);
          return reply.code(201).send({ success: true, data: deal });
        }
      );

      // ─── CONVERT TO RENEWAL ─────────────────────────────────────────────
      r.post(
        '/deals/:id/convert-to-renewal',
        { preHandler: requirePermission(PERMISSIONS.DEALS.CREATE) },
        async (request, reply) => {
          const { id } = IdParamSchema.parse(request.params);
          const parsed = ConvertToRenewalSchema.safeParse(request.body ?? {});
          if (!parsed.success) {
            throw new ValidationError('Invalid body', parsed.error.flatten());
          }
          const jwt = request.user as JwtPayload;
          const deal = await deals.convertDealToRenewal(jwt.tenantId, id, parsed.data);
          return reply.code(201).send({ success: true, data: deal });
        }
      );

      // ─── DELETE (soft) ──────────────────────────────────────────────────
      r.delete(
        '/deals/:id',
        { preHandler: requirePermission(PERMISSIONS.DEALS.DELETE) },
        async (request, reply) => {
          const { id } = IdParamSchema.parse(request.params);
          const jwt = request.user as JwtPayload;
          // Data-governance guard (opt-in): record lock (423) → sharing write (403).
          const guard = await guardRecordWrite(prisma, jwt, 'deal', id, request.headers.authorization);
          if (!guard.ok) {
            return reply.code(guard.status).send({ success: false, error: { code: guard.code, message: guard.message, requestId: request.id } });
          }
          const data = await salesRecords.archive(engineContextFromJwt(request.id, jwt), { entityType: 'deal', id });
          return reply.send({ success: true, data });
        }
      );

      r.post(
        '/deals/:id/restore',
        { preHandler: requirePermission(PERMISSIONS.DEALS.UPDATE) },
        async (request, reply) => {
          const { id } = IdParamSchema.parse(request.params);
          const jwt = request.user as JwtPayload;
          // Data-governance guard (opt-in): record lock (423) → sharing write (403).
          const guard = await guardRecordWrite(prisma, jwt, 'deal', id, request.headers.authorization, 'archived');
          if (!guard.ok) {
            return reply.code(guard.status).send({ success: false, error: { code: guard.code, message: guard.message, requestId: request.id } });
          }
          const deal = await salesRecords.restore(engineContextFromJwt(request.id, jwt), { entityType: 'deal', id });
          return reply.send({ success: true, data: deal });
        }
      );
    },
    { prefix: '/api/v1' }
  );
}
