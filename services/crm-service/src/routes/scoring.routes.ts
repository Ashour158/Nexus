import { observedDealOutcomes, outcomeWindowDays } from '../lib/ai/observed-outcomes.js';
import { ratesService } from '../lib/currency.js';
import { getReadBlockedFields } from '../lib/write-guards.js';
import { parentSharingRefusal } from '../lib/record-sharing-guard.js';
import { buildReadAccessContext, resolveSubordinateIds } from '../lib/access-context.js';
import { filterReadableRecords } from '../lib/sharing.js';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { syncCapacity } from '../lib/lead-capacity.js';
import { guardRecordWrite } from '../lib/record-write-guard.js';
import type { JwtPayload } from '@nexus/shared-types';
import { PERMISSIONS, requirePermission, resolveRecordScope, ValidationError } from '@nexus/service-utils';
import type { CrmPrisma } from '../prisma.js';

const ManualRoutingSchema = z.object({
  territoryId: z.string().min(1),
  salesRepId: z.string().min(1),
  reason: z.string().optional(),
});
import {
  recalculateAccountHealth,
} from '../lib/lead-scoring.engine.js';
import { DeterministicScoringEngine } from '../lib/deterministic-scoring.engine.js';
import {
  scoreDeal,
  scoreLead,
  detectAtRiskDeal,
  retrainModel,
  rollbackModel,
} from '../lib/ai/scoring.service.js';

function resolveTenantId(req: { user?: unknown }): string | undefined {
  const user = (req as any).user as JwtPayload | undefined;
  return user?.tenantId;
}

export async function registerScoringRoutes(app: FastifyInstance, prisma: CrmPrisma): Promise<void> {
  await app.register(async (r) => {
    // Legacy scoring routes (keeping for backward compatibility)
    r.get('/lead-scores', { preHandler: requirePermission(PERMISSIONS.LEADS.READ) }, async (req, reply) => {
      const tenantId = resolveTenantId(req);
      if (!tenantId) return reply.code(400).send({ success: false, error: { code: 'VALIDATION_ERROR', message: 'tenant is required', requestId: req.id } });
      const { tier, limit = '50', offset = '0' } = req.query as Record<string, string>;
      const where: Record<string, unknown> = { tenantId };
      if (tier) where.tier = tier;
      const take = Number.parseInt(limit, 10) || 50;
      const skip = Number.parseInt(offset, 10) || 0;
      const [data, total] = await Promise.all([
        prisma.leadScore.findMany({
          where,
          include: {
            lead: {
              select: {
                id: true,
                firstName: true,
                lastName: true,
                email: true,
                company: true,
                status: true,
              },
            },
          },
          orderBy: { score: 'desc' },
          take,
          skip,
        }),
        prisma.leadScore.count({ where }),
      ]);
      return reply.send({ success: true, data: { rows: data, total } });
    });

    r.get('/lead-scores/:leadId', { preHandler: requirePermission(PERMISSIONS.LEADS.READ) }, async (req, reply) => {
      const tenantId = resolveTenantId(req);
      if (!tenantId) return reply.code(400).send({ success: false, error: { code: 'VALIDATION_ERROR', message: 'tenant is required', requestId: req.id } });
      const { leadId } = req.params as { leadId: string };
      const score = await prisma.leadScore.findFirst({ where: { tenantId, leadId } });
      if (!score) return reply.code(404).send({ success: false, error: { code: 'NOT_FOUND', message: 'Score not found', requestId: req.id } });
      return reply.send({ success: true, data: score });
    });

    r.post('/lead-scores/:leadId/recalculate', { preHandler: requirePermission(PERMISSIONS.LEADS.UPDATE) }, async (req, reply) => {
      const tenantId = resolveTenantId(req);
      if (!tenantId) return reply.code(400).send({ success: false, error: { code: 'VALIDATION_ERROR', message: 'tenant is required', requestId: req.id } });
      const { leadId } = req.params as { leadId: string };

      // Use deterministic scoring
      const scoringEngine = new DeterministicScoringEngine(prisma, tenantId);
      await scoringEngine.recalculateScoreRealTime(leadId);

      const updated = await prisma.leadScore.findFirst({ where: { tenantId, leadId } });
      return reply.send({ success: true, data: updated });
    });

    // New deterministic scoring routes
    r.get('/scoring/lead-scores/:leadId', { preHandler: requirePermission(PERMISSIONS.LEADS.READ) }, async (req, reply) => {
      const tenantId = resolveTenantId(req);
      if (!tenantId) return reply.code(400).send({ success: false, error: { code: 'VALIDATION_ERROR', message: 'tenant is required', requestId: req.id } });
      const { leadId } = req.params as { leadId: string };

      const scoringEngine = new DeterministicScoringEngine(prisma, tenantId);
      const result = await scoringEngine.calculateScore(leadId);

      return reply.send({ success: true, data: result });
    });

    r.post('/scoring/lead-scores/:leadId/recalculate', { preHandler: requirePermission(PERMISSIONS.LEADS.UPDATE) }, async (req, reply) => {
      const tenantId = resolveTenantId(req);
      if (!tenantId) return reply.code(400).send({ success: false, error: { code: 'VALIDATION_ERROR', message: 'tenant is required', requestId: req.id } });
      const { leadId } = req.params as { leadId: string };

      const scoringEngine = new DeterministicScoringEngine(prisma, tenantId);
      await scoringEngine.recalculateScoreRealTime(leadId);

      const result = await scoringEngine.calculateScore(leadId);
      return reply.send({ success: true, data: result });
    });

    r.get('/scoring/lead-scores/:leadId/insights', { preHandler: requirePermission(PERMISSIONS.LEADS.READ) }, async (req, reply) => {
      const tenantId = resolveTenantId(req);
      if (!tenantId) return reply.code(400).send({ success: false, error: { code: 'VALIDATION_ERROR', message: 'tenant is required', requestId: req.id } });
      const { leadId } = req.params as { leadId: string };

      const scoringEngine = new DeterministicScoringEngine(prisma, tenantId);
      const insights = await scoringEngine.getScoringInsights(leadId);

      return reply.send({ success: true, data: insights });
    });

    r.post('/scoring/batch-recalculate', { preHandler: requirePermission(PERMISSIONS.LEADS.UPDATE) }, async (req, reply) => {
      const tenantId = resolveTenantId(req);
      if (!tenantId) return reply.code(400).send({ success: false, error: { code: 'VALIDATION_ERROR', message: 'tenant is required', requestId: req.id } });
      const { leadIds } = req.body as { leadIds: string[] };

      if (!Array.isArray(leadIds) || leadIds.length === 0) {
        return reply.code(400).send({ success: false, error: { code: 'VALIDATION_ERROR', message: 'leadIds array is required', requestId: req.id } });
      }

      const scoringEngine = new DeterministicScoringEngine(prisma, tenantId);
      await scoringEngine.batchRecalculateScores(leadIds);

      return reply.send({ success: true, data: { message: `Recalculated scores for ${leadIds.length} leads` } });
    });

    // Automated routing routes
    r.get('/routing/decisions', async (req, reply) => {
      const tenantId = resolveTenantId(req);
      if (!tenantId) return reply.code(400).send({ success: false, error: { code: 'VALIDATION_ERROR', message: 'tenant is required', requestId: req.id } });
      const { priority, limit = '50', offset = '0' } = req.query as Record<string, string>;

      const where: Record<string, unknown> = { tenantId };
      if (priority) where.priority = priority;

      const take = Number.parseInt(limit, 10) || 50;
      const skip = Number.parseInt(offset, 10) || 0;

      const [data, total] = await Promise.all([
        prisma.leadRoutingEvent.findMany({
          where,
          include: {
            lead: {
              select: {
                id: true,
                firstName: true,
                lastName: true,
                email: true,
                company: true,
              },
            },
            territory: {
              select: { id: true, name: true },
            },
            salesRep: {
              select: { id: true, user: { select: { firstName: true, lastName: true } } },
            },
          },
          orderBy: { createdAt: 'desc' },
          take,
          skip,
        }),
        prisma.leadRoutingEvent.count({ where }),
      ]);

      return reply.send({ success: true, data: { rows: data, total } });
    });

    r.get('/routing/territories', async (req, reply) => {
      const tenantId = resolveTenantId(req);
      if (!tenantId) return reply.code(400).send({ success: false, error: { code: 'VALIDATION_ERROR', message: 'tenant is required', requestId: req.id } });

      const territories = await prisma.territory.findMany({
        where: { tenantId, isActive: true },
        include: {
          salesReps: {
            where: { isActive: true },
            include: { user: true },
            select: {
              id: true,
              capacity: true,
              user: { select: { firstName: true, lastName: true } }
            }
          },
          _count: {
            select: { leads: true }
          }
        }
      });

      return reply.send({ success: true, data: territories });
    });

    r.post('/routing/manual/:leadId', { preHandler: requirePermission(PERMISSIONS.LEADS.UPDATE) }, async (req, reply) => {
      const tenantId = resolveTenantId(req);
      if (!tenantId) return reply.code(400).send({ success: false, error: { code: 'VALIDATION_ERROR', message: 'tenant is required', requestId: req.id } });
      const { leadId } = req.params as { leadId: string };
      const parsed = ManualRoutingSchema.safeParse(req.body);
      if (!parsed.success) {
        throw new ValidationError('Invalid body', parsed.error.flatten());
      }
      const { territoryId, salesRepId, reason } = parsed.data;

      const jwt = req.user as JwtPayload;
      if (!jwt.roles?.some(role => ['manager', 'admin', 'sales_manager', 'super_admin'].includes(role.toLowerCase()))) {
        return reply.code(403).send({ success: false, error: 'Manager permission required.' });
      }
      const guard = await guardRecordWrite(prisma, jwt, 'lead', leadId, req.headers.authorization);
      if (!guard.ok) return reply.code(guard.status).send({ success: false, error: guard.message });
      // Validate territory and sales rep exist
      const territory = await prisma.territory.findFirst({
        where: { id: territoryId, tenantId, isActive: true }
      });
      if (!territory) return reply.code(404).send({ success: false, error: { code: 'NOT_FOUND', message: 'Territory not found', requestId: req.id } });

      const salesRep = await prisma.salesRep.findFirst({
        where: { id: salesRepId, tenantId, territoryId, isActive: true, user: { tenantId, isActive: true } }
      });
      if (!salesRep) return reply.code(404).send({ success: false, error: { code: 'NOT_FOUND', message: 'Sales rep not found', requestId: req.id } });

      const routingEvent = await prisma.$transaction(async tx => {
        const lead = await tx.lead.findFirstOrThrow({ where: { id: leadId, tenantId, deletedAt: null } });
        const assignmentReason = reason || 'Manual routing';
        await tx.lead.update({
          where: { id: leadId, tenantId, updatedAt: lead.updatedAt },
          data: {
            assignedTo: salesRepId, ownerId: salesRep.userId, territoryId,
            assignmentReason, needsAssignment: false, priority: 'medium',
          },
        });
        await syncCapacity(tx, tenantId, lead.assignedTo, salesRepId);
        return tx.leadRoutingEvent.create({
          data: {
            tenantId, leadId, territoryId, salesRepId, priority: 'medium',
            reason: assignmentReason, confidence: 1.0,
            alternativeRoutes: { dueAt: lead.firstTouchDueAt?.toISOString() ?? null },
          },
        });
      });

      return reply.send({ success: true, data: routingEvent });
    });

    // Account health routes (keeping existing)
    r.get('/account-health', {preHandler:requirePermission(PERMISSIONS.ACCOUNTS.READ)}, async (req, reply) => {
      const tenantId = resolveTenantId(req);
      if (!tenantId) return reply.code(400).send({ success: false, error: { code: 'VALIDATION_ERROR', message: 'tenant is required', requestId: req.id } });
      const { riskLevel, limit = '50', offset = '0' } = req.query as Record<string, string>;
      const jwt = req.user as JwtPayload;
      const access = await buildReadAccessContext(jwt,'account',req.headers.authorization,prisma);
      const team = access.teamIds ?? await resolveSubordinateIds(jwt, req.headers.authorization);
      const blocked = await getReadBlockedFields(prisma,tenantId,'account',access.roles);
      const take = Math.max(1,Math.min(200, Number.parseInt(limit,10) || 50));
      const skip = Math.max(0, Number.parseInt(offset,10) || 0);
      const candidates = await prisma.accountHealthScore.findMany({
        where:{tenantId,...(riskLevel && {riskLevel}),account:{tenantId,deletedAt:null,AND:[access.ownershipWhere]}},
        select:{account:{select:{id:true,ownerId:true,territoryId:true}}},
        orderBy:[{score:'asc'},{accountId:'asc'}],
      });
      const ids:string[]=[];
      for(let start=0;start<candidates.length;start+=2000) {
        const visible=await filterReadableRecords(prisma,tenantId,jwt,'account',
          candidates.slice(start,start+2000).map(row=>row.account),team);
        ids.push(...visible.map(row=>row.id));
      }
      const rows=await prisma.accountHealthScore.findMany({
        where:{tenantId,accountId:{in:ids.slice(skip,skip+take)}},
        include:{account:{select:{id:true,name:!blocked.has('name'),industry:!blocked.has('industry'),tier:!blocked.has('tier')}}},
        orderBy:[{score:'asc'},{accountId:'asc'}],
      });
      return reply.send({success:true,data:{rows,total:ids.length}});
    });

    r.get('/account-health/:accountId', {preHandler:requirePermission(PERMISSIONS.ACCOUNTS.READ)}, async (req, reply) => {
      const tenantId = resolveTenantId(req);
      if (!tenantId) return reply.code(400).send({ success: false, error: { code: 'VALIDATION_ERROR', message: 'tenant is required', requestId: req.id } });
      const { accountId } = req.params as { accountId: string };
      const denied = await parentSharingRefusal(prisma,req.user as JwtPayload,req.id,[['account',accountId]],req.headers.authorization);
      if(denied) return reply.code(denied.status).send(denied.body);
      const score = await prisma.accountHealthScore.findFirst({
        where: { tenantId, accountId },
      });
      if (!score) return reply.code(404).send({ success: false, error: { code: 'NOT_FOUND', message: 'Score not found', requestId: req.id } });
      return reply.send({ success: true, data: score });
    });

    r.post('/account-health/:accountId/recalculate', {preHandler:requirePermission(PERMISSIONS.ACCOUNTS.UPDATE)}, async (req, reply) => {
      const tenantId = resolveTenantId(req);
      if (!tenantId) return reply.code(400).send({ success: false, error: { code: 'VALIDATION_ERROR', message: 'tenant is required', requestId: req.id } });
      const { accountId } = req.params as { accountId: string };
      const denied = await parentSharingRefusal(prisma,req.user as JwtPayload,req.id,[['account',accountId]],req.headers.authorization);
      if(denied) return reply.code(denied.status).send(denied.body);
      await recalculateAccountHealth(prisma, tenantId, accountId);
      const updated = await prisma.accountHealthScore.findFirst({
        where: { tenantId, accountId },
      });
      return reply.send({ success: true, data: updated });
    });

    // Scoring rules management (keeping existing)
    r.get('/scoring-rules', async (req, reply) => {
      const tenantId = resolveTenantId(req);
      if (!tenantId) return reply.code(400).send({ success: false, error: { code: 'VALIDATION_ERROR', message: 'tenant is required', requestId: req.id } });
      const data = await prisma.leadScoringRule.findMany({
        where: { tenantId },
        orderBy: { signal: 'asc' },
      });
      return reply.send({ success: true, data });
    });

    r.post('/scoring-rules', { preHandler: requirePermission(PERMISSIONS.SETTINGS.WRITE) }, async (req, reply) => {
      const tenantId = resolveTenantId(req);
      if (!tenantId) return reply.code(400).send({ success: false, error: { code: 'VALIDATION_ERROR', message: 'tenant is required', requestId: req.id } });
      const body = req.body as {
        name: string;
        signal: string;
        points: number;
        condition?: Record<string, unknown>;
      };
      const rule = await prisma.leadScoringRule.create({
        data: {
          tenantId,
          name: body.name,
          signal: body.signal,
          points: Number(body.points),
          condition: body.condition ?? {},
        },
      });
      return reply.code(201).send({ success: true, data: rule });
    });

    r.patch('/scoring-rules/:id', { preHandler: requirePermission(PERMISSIONS.SETTINGS.WRITE) }, async (req, reply) => {
      const tenantId = resolveTenantId(req);
      if (!tenantId) return reply.code(400).send({ success: false, error: { code: 'VALIDATION_ERROR', message: 'tenant is required', requestId: req.id } });
      const { id } = req.params as { id: string };
      const body = req.body as Partial<{
        name: string;
        points: number;
        condition: Record<string, unknown>;
        isActive: boolean;
      }>;
      const updated = await prisma.leadScoringRule.updateMany({
        where: { id, tenantId, deletedAt: null },
        data: body,
      });
      return reply.send({ success: true, data: { updated: updated.count } });
    });

    r.delete('/scoring-rules/:id', { preHandler: requirePermission(PERMISSIONS.SETTINGS.WRITE) }, async (req, reply) => {
      const tenantId = resolveTenantId(req);
      if (!tenantId) return reply.code(400).send({ success: false, error: { code: 'VALIDATION_ERROR', message: 'tenant is required', requestId: req.id } });
      const { id } = req.params as { id: string };
      await prisma.leadScoringRule.updateMany({ where: { id, tenantId }, data: { deletedAt: new Date() } });
      return reply.send({ success: true, data: { id, deleted: true } });
    });

    r.post('/scoring-rules/:id/restore', { preHandler: requirePermission(PERMISSIONS.SETTINGS.WRITE) }, async (req, reply) => {
      const tenantId = resolveTenantId(req);
      if (!tenantId) return reply.code(400).send({ success: false, error: { code: 'VALIDATION_ERROR', message: 'tenant is required', requestId: req.id } });
      const { id } = req.params as { id: string };
      const result = await prisma.leadScoringRule.updateMany({
        where: { id, tenantId, deletedAt: { not: null } },
        data: { deletedAt: null },
      });
      if (result.count === 0) return reply.code(404).send({ success: false, error: { code: 'NOT_FOUND', message: 'Scoring rule not found', requestId: req.id } });
      return reply.send({ success: true, data: { id, restored: true } });
    });

    // Analytics routes (keeping existing)
    async function commercialRows(jwt:JwtPayload, auth:string|undefined, since:Date, ownerId?:string) {
      const tenantId=jwt.tenantId;
      const access=await buildReadAccessContext(jwt,'deal',auth,prisma);
      const hidden=await getReadBlockedFields(prisma,tenantId,'deal',access.roles);
      const all=await prisma.deal.findMany({
        where:{tenantId,deletedAt:null,isWorkspaceSample:false,AND:[access.ownershipWhere],ownerId,
          status:{in:['WON','LOST']},OR:[{actualCloseDate:{gte:since}},{actualCloseDate:null,updatedAt:{gte:since}}]},
        select:{id:true,ownerId:true,territoryId:true,currency:true,status:true,actualCloseDate:true,updatedAt:true,amount:true,lostReason:true},
      });
      const rows=await filterReadableRecords(prisma,tenantId,jwt,'deal',all,access.teamIds??await resolveSubordinateIds(jwt,auth));
      const native=new Set(rows.map(r=>r.currency));
      const rates = await ratesService.snapshot(tenantId);
      const currency=rates.baseCurrency || (native.size===1?rows[0]?.currency:null);
      const deals=await Promise.all(rows.map(async row=>{
        const value=hidden.has('amount')||hidden.has('currency')||!currency?null:currency===row.currency?
          Number(row.amount):await ratesService.convertToBase(tenantId,Number(row.amount),row.currency).then(x=>x.resolved?x.baseAmount:null);
        return {...row,amount:value,lostReason:hidden.has('lostReason')?null:row.lostReason};
      }));
      return {deals,currency};
    }

    r.get('/analytics/leaderboard', { preHandler: requirePermission(PERMISSIONS.DEALS.READ) }, async (req, reply) => {
      const tenantId = resolveTenantId(req);
      if (!tenantId) return reply.code(400).send({ success: false, error: { code: 'VALIDATION_ERROR', message: 'tenant is required', requestId: req.id } });
      const { period = '30' } = req.query as { period?: string };
      const since = new Date();
      since.setDate(since.getDate() - (Number.parseInt(period, 10) || 30));

      const {deals,currency}=await commercialRows(req.user as JwtPayload,req.headers.authorization,since);
      const groups=new Map<string,{repId:string;wonDeals:number;totalRevenue:number|null}>();
      for (const row of deals) {
        if(row.status!=='WON')continue;
        const rep=groups.get(row.ownerId)??{repId:row.ownerId,wonDeals:0,totalRevenue:0};
        rep.wonDeals++;
        rep.totalRevenue=rep.totalRevenue===null||row.amount===null?null:rep.totalRevenue+row.amount;
        groups.set(row.ownerId,rep);
      }
      const data=[...groups.values()].sort((a,b)=>(b.totalRevenue??0)-(a.totalRevenue??0)||b.wonDeals-a.wonDeals)
        .map((rep,index)=>({...rep,rank:index+1,currency}));
      return reply.send({ success: true, data: { rows: data, period: Number.parseInt(period, 10) || 30 } });
    });

    r.get('/analytics/win-loss', { preHandler: requirePermission(PERMISSIONS.DEALS.READ) }, async (req, reply) => {
      const tenantId = resolveTenantId(req);
      if (!tenantId) return reply.code(400).send({ success: false, error: { code: 'VALIDATION_ERROR', message: 'tenant is required', requestId: req.id } });
      const { repId, period = '90' } = req.query as Record<string, string>;
      const since = new Date();
      since.setDate(since.getDate() - (Number.parseInt(period, 10) || 90));
      const {deals,currency}=await commercialRows(req.user as JwtPayload,req.headers.authorization,since,repId);
      const won = deals.filter((d) => d.status === 'WON');
      const lost = deals.filter((d) => d.status === 'LOST');
      const winRate = deals.length > 0 ? Math.round((won.length / deals.length) * 100) : 0;
      const wonRevenue = won.some(d=>d.amount===null)?null:won.reduce((sum, d) => sum + Number(d.amount || 0), 0);
      const lostRevenue = lost.some(d=>d.amount===null)?null:lost.reduce((sum, d) => sum + Number(d.amount || 0), 0);
      const lostReasons: Record<string, number> = {};
      for (const d of lost) {
        const reason = d.lostReason || 'Unknown';
        lostReasons[reason] = (lostReasons[reason] ?? 0) + 1;
      }

      const monthlyTrend: Array<{ month: string; won: number; lost: number; winRate: number }> = [];
      for (let i = 5; i >= 0; i -= 1) {
        const start = new Date();
        start.setMonth(start.getMonth() - i, 1);
        start.setHours(0, 0, 0, 0);
        const end = new Date(start);
        end.setMonth(end.getMonth() + 1);
        const monthDeals = deals.filter((d) => {
          const closeDate = d.actualCloseDate ?? d.updatedAt;
          return closeDate >= start && closeDate < end;
        });
        const monthWon = monthDeals.filter((d) => d.status === 'WON');
        monthlyTrend.push({
          month: start.toLocaleString('default', { month: 'short', year: '2-digit' }),
          won: monthWon.length,
          lost: monthDeals.length - monthWon.length,
          winRate: monthDeals.length > 0 ? Math.round((monthWon.length / monthDeals.length) * 100) : 0,
        });
      }

      return reply.send({
        success: true,
        data: {
          summary: {
            totalDeals: deals.length,
            wonDeals: won.length,
            lostDeals: lost.length,
            winRate,
            currency, wonRevenue,
            lostRevenue,
          },
          lostReasons: Object.entries(lostReasons)
            .map(([reason, count]) => ({ reason, count }))
            .sort((a, b) => b.count - a.count),
          monthlyTrend,
        },
      });
    });

    // ─── EXPLAINABLE PREDICTIVE AI ──────────────────────────────────────────
    // In-tenant logistic model: real probabilities + "show me why" feature
    // contributions. All fail-open; a scoring error yields a 200 with lowData.

    // Recompute + persist a deal's AI win prediction on demand.
    r.post(
      '/ai/deals/:id/score',
      { preHandler: requirePermission(PERMISSIONS.DEALS.UPDATE) },
      async (req, reply) => {
        const tenantId = resolveTenantId(req);
        if (!tenantId) return reply.code(400).send({ success: false, error: { code: 'VALIDATION_ERROR', message: 'tenant is required', requestId: req.id } });
        const { id } = req.params as { id: string };
        const result = await scoreDeal(prisma, tenantId, id);
        if (!result) return reply.code(404).send({ success: false, error: { code: 'NOT_FOUND', message: 'Deal not found or not scorable', requestId: req.id } });
        return reply.send({ success: true, data: result });
      }
    );

    // Read a lead's AI conversion prediction (scores on demand if stale/absent).
    r.get(
      '/leads/:id/ai-prediction',
      { preHandler: requirePermission(PERMISSIONS.LEADS.READ) },
      async (req, reply) => {
        const tenantId = resolveTenantId(req);
        if (!tenantId) return reply.code(400).send({ success: false, error: { code: 'VALIDATION_ERROR', message: 'tenant is required', requestId: req.id } });
        const { id } = req.params as { id: string };
        const result = await scoreLead(prisma, tenantId, id);
        if (!result) return reply.code(404).send({ success: false, error: { code: 'NOT_FOUND', message: 'Lead not found', requestId: req.id } });
        return reply.send({ success: true, data: result });
      }
    );

    // Explainable at-risk / anomaly detection for a deal.
    r.get(
      '/ai/deals/:id/at-risk',
      { preHandler: requirePermission(PERMISSIONS.DEALS.READ) },
      async (req, reply) => {
        const tenantId = resolveTenantId(req);
        if (!tenantId) return reply.code(400).send({ success: false, error: { code: 'VALIDATION_ERROR', message: 'tenant is required', requestId: req.id } });
        const { id } = req.params as { id: string };
        const result = await detectAtRiskDeal(prisma, tenantId, id);
        return reply.send({ success: true, data: result });
      }
    );

    // Retrain a tenant's model from its own history and activate the new version.
    // Guarded by an admin-ish permission (settings:write); honestly reports when
    // it keeps priors due to insufficient data.
    r.post(
      '/ai/models/retrain',
      { preHandler: requirePermission(PERMISSIONS.SETTINGS.WRITE) },
      async (req, reply) => {
        const tenantId = resolveTenantId(req);
        if (!tenantId) return reply.code(400).send({ success: false, error: { code: 'VALIDATION_ERROR', message: 'tenant is required', requestId: req.id } });
        const { kind } = (req.body ?? {}) as { kind?: string };
        if (kind !== 'deal_win' && kind !== 'lead_conversion') {
          return reply.code(400).send({ success: false, error: { code: 'VALIDATION_ERROR', message: 'kind must be "deal_win" or "lead_conversion"', requestId: req.id } });
        }
        const result = await retrainModel(prisma, tenantId, kind);
        return reply.send({ success: true, data: result });
      }
    );

    r.post('/ai/models/rollback', { preHandler: requirePermission(PERMISSIONS.SETTINGS.WRITE) }, async (req, reply) => {
      const user = req.user as JwtPayload;
      const body = z.object({ activeId: z.string().uuid() }).strict().parse(req.body);
      const restored = await rollbackModel(prisma, user.tenantId, body.activeId, user.sub);
      if (!restored) return reply.code(409).send({ success: false, error: {
        code: 'MODEL_CHANGED', message: 'The model changed or has no verified predecessor. Refresh the list.', requestId: req.id,
      } });
      return reply.send({ success: true, data: restored });
    });

    // List a tenant's model versions (audit / rollback visibility).
    r.get(
      '/ai/models',
      { preHandler: requirePermission(PERMISSIONS.SETTINGS.READ) },
      async (req, reply) => {
        const tenantId = resolveTenantId(req);
        if (!tenantId) return reply.code(400).send({ success: false, error: { code: 'VALIDATION_ERROR', message: 'tenant is required', requestId: req.id } });
        if ((req.query as { outcomes?: string }).outcomes === 'deals') {
          const jwt = req.user as JwtPayload;
          const scope = resolveRecordScope(jwt.permissions ?? [], PERMISSIONS.DEALS.READ);
          const denied = () => reply.code(403).send({ success: false, error: {
            code: 'FORBIDDEN', message: 'Outcome reporting needs access to deals and scoring fields.', requestId: req.id,
          } });
          if (!scope) return denied();
          const auth = req.headers.authorization;
          const access = await buildReadAccessContext(jwt, 'deal', auth, prisma);
          const blocked = await getReadBlockedFields(prisma, tenantId, 'deal', access.roles);
          if (['ownerId', 'status', 'createdAt', 'actualCloseDate', 'aiWinProbability', 'aiInsights', 'aiScoredAt', 'aiScore']
            .some(field => blocked.has(field))) return denied();
          const asOf = new Date();
          const since = new Date(asOf.getTime() - 2 * outcomeWindowDays * 86_400_000);
          const selected = await prisma.deal.findMany({
            where: { tenantId, deletedAt: null, isWorkspaceSample: false, AND: [access.ownershipWhere],
              status: { in: ['WON', 'LOST'] }, actualCloseDate: { gte: since, lte: asOf } },
            orderBy: [{ actualCloseDate: 'desc' }, { id: 'desc' }], take: 1000,
            select: { id: true, ownerId: true, territoryId: true, status: true, createdAt: true,
              actualCloseDate: true, aiScoredAt: true, aiWinProbability: true, aiInsights: true },
          });
          const team = access.teamIds ?? (scope === 'own' || access.roles.some(role => ['ADMIN', 'SUPER_ADMIN'].includes(role))
            ? new Set([jwt.sub]) : await resolveSubordinateIds(jwt, auth));
          const visible = await filterReadableRecords(prisma, tenantId, jwt, 'deal', selected, team);
          return reply.header('Cache-Control', 'private, no-store').send({
            // A capped result may omit earlier closures. Never present it
            // as a complete pair of time windows.
            success: true, data: observedDealOutcomes(visible, asOf, selected.length >= 1000),
          });
        }
        const models = await prisma.aiModel.findMany({
          where: { tenantId },
          orderBy: [{ kind: 'asc' }, { version: 'desc' }],
          select: { id: true, kind: true, version: true, sampleSize: true, metrics: true, isActive: true, trainedAt: true },
        });
        return reply.send({ success: true, data: models.map(model => {
          if (!model.metrics || typeof model.metrics !== 'object' || Array.isArray(model.metrics)) return model;
          const metrics = { ...model.metrics };
          delete metrics.rolledBackBy;
          return { ...model, metrics };
        }) });
      }
    );
  }, { prefix: '/api/v1' });
}
