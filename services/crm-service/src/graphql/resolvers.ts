import { checkPermission, PERMISSIONS } from '@nexus/service-utils';
import { createContactsService } from '../services/contacts.service.js';
import { createLeadsService } from '../services/leads.service.js';
import { getReadBlockedFields } from '../lib/write-guards.js';
import { removeDealProjectionCopies } from '../lib/deal-projection.js';
import { createAccountsService } from '../services/accounts.service.js';
import { createDealsService } from '../services/deals.service.js';
import { UpdateDealSchema } from '@nexus/validation';
import { regulated } from '../lib/regulated-review.js';
import { canConfigurePipelines } from '../lib/pipeline-admin.js';
import { activityVisibility } from '../lib/private-coaching.js';
import { GraphQLError, GraphQLScalarType, Kind } from 'graphql';
import {
  assertCreatable,
  assertReadableRecord,
  assertWritableRecord,
  readableRecords,
  requireTenant,
} from './sharing-guard.js';
import { invalidateListCache } from '../lib/read-cache.js';
import type { GraphQLContext } from './context.js';

function pipelineAdminTenant(ctx: GraphQLContext, tenantId: string): string {
  if (ctx.jwt?.tenantId !== tenantId || !canConfigurePipelines(ctx.jwt)) {
    throw new GraphQLError('Only a workspace super administrator can configure pipelines and stages', {
      extensions: { code: 'FORBIDDEN' },
    });
  }
  return tenantId;
}

const DateTime = new GraphQLScalarType({
  name: 'DateTime',
  serialize: (value) => (value instanceof Date ? value.toISOString() : value),
  parseValue: (value) => (typeof value === 'string' ? new Date(value) : value),
  parseLiteral: (ast) => (ast.kind === Kind.STRING ? new Date(ast.value) : null),
});

const JSONScalar = new GraphQLScalarType({
  name: 'JSON',
  serialize: (value) => value,
  parseValue: (value) => value,
  parseLiteral: (ast) => {
    if (ast.kind === Kind.STRING) return ast.value;
    if (ast.kind === Kind.INT) return parseInt(ast.value, 10);
    if (ast.kind === Kind.FLOAT) return parseFloat(ast.value);
    if (ast.kind === Kind.BOOLEAN) return ast.value;
    if (ast.kind === Kind.NULL) return null;
    return null;
  },
});

function mapRecord(record: any): any {
  if (!record) return null;
  const mapped: any = {};
  for (const key of Object.keys(record)) {
    const val = record[key];
    if (val && typeof val === 'object' && typeof val.toNumber === 'function') {
      mapped[key] = val.toNumber();
    } else {
      mapped[key] = val;
    }
  }
  removeDealProjectionCopies(mapped);
  return mapped;
}

export const resolvers = {
  DateTime,
  JSON: JSONScalar,
  Query: {
    async contacts(_parent: unknown, { limit = 20, offset = 0 }: { limit?: number; offset?: number }, ctx: GraphQLContext) {
      const tenantId = requireTenant(ctx);
      const records = await ctx.prisma.contact.findMany({ where: { tenantId }, take: Math.min(limit, 100), skip: offset });
      return (await readableRecords(ctx, 'contact', records)).map(mapRecord);
    },
    async contact(_parent: unknown, { id }: { id: string }, ctx: GraphQLContext) {
      const tenantId = await assertReadableRecord(ctx, 'contact', id);
      const record = await ctx.prisma.contact.findFirst({ where: { id, tenantId } });
      return record ? mapRecord(record) : null;
    },
    async accounts(_parent: unknown, { limit = 20, offset = 0 }: { limit?: number; offset?: number }, ctx: GraphQLContext) {
      const tenantId = requireTenant(ctx);
      const records = await ctx.prisma.account.findMany({ where: { tenantId }, take: Math.min(limit, 100), skip: offset });
      return (await readableRecords(ctx, 'account', records)).map(mapRecord);
    },
    async account(_parent: unknown, { id }: { id: string }, ctx: GraphQLContext) {
      const tenantId = await assertReadableRecord(ctx, 'account', id);
      const record = await ctx.prisma.account.findFirst({ where: { id, tenantId } });
      return record ? mapRecord(record) : null;
    },
    async deals(_parent: unknown, { limit = 20, offset = 0 }: { limit?: number; offset?: number }, ctx: GraphQLContext) {
      const tenantId = requireTenant(ctx);
      const records = await ctx.prisma.deal.findMany({ where: { tenantId }, take: Math.min(limit, 100), skip: offset });
      return (await readableRecords(ctx, 'deal', records)).map(mapRecord);
    },
    async deal(_parent: unknown, { id }: { id: string }, ctx: GraphQLContext) {
      const tenantId = await assertReadableRecord(ctx, 'deal', id);
      const record = await ctx.prisma.deal.findFirst({ where: { id, tenantId } });
      return record ? mapRecord(record) : null;
    },
    async activities(_parent: unknown, { limit = 20, offset = 0 }: { limit?: number; offset?: number }, ctx: GraphQLContext) {
      const tenantId = requireTenant(ctx);
      const records = await ctx.prisma.activity.findMany({ where: { tenantId, ...activityVisibility() }, take: Math.min(limit, 100), skip: offset });
      return (await readableRecords(ctx, 'activity', records)).map(mapRecord);
    },
    async activity(_parent: unknown, { id }: { id: string }, ctx: GraphQLContext) {
      const tenantId = await assertReadableRecord(ctx, 'activity', id);
      const record = await ctx.prisma.activity.findFirst({ where: { id, tenantId, ...activityVisibility() } });
      return record ? mapRecord(record) : null;
    },
    async pipelines(_parent: unknown, { limit = 20, offset = 0 }: { limit?: number; offset?: number }, ctx: GraphQLContext) {
      const tenantId = requireTenant(ctx);
      const records = await ctx.prisma.pipeline.findMany({ where: { tenantId }, take: Math.min(limit, 100), skip: offset });
      return records.map(mapRecord);
    },
    async pipeline(_parent: unknown, { id }: { id: string }, ctx: GraphQLContext) {
      const tenantId = requireTenant(ctx);
      const record = await ctx.prisma.pipeline.findFirst({ where: { id, tenantId } });
      return record ? mapRecord(record) : null;
    },
    async stages(_parent: unknown, { pipelineId }: { pipelineId: string }, ctx: GraphQLContext) {
      const tenantId = requireTenant(ctx);
      const records = await ctx.prisma.stage.findMany({ where: { pipelineId, tenantId } });
      return records.map(mapRecord);
    },
    async stage(_parent: unknown, { id }: { id: string }, ctx: GraphQLContext) {
      const tenantId = requireTenant(ctx);
      const record = await ctx.prisma.stage.findFirst({ where: { id, tenantId } });
      return record ? mapRecord(record) : null;
    },
    async notes(_parent: unknown, { limit = 20, offset = 0 }: { limit?: number; offset?: number }, ctx: GraphQLContext) {
      const tenantId = requireTenant(ctx);
      const records = await ctx.prisma.note.findMany({ where: { tenantId }, take: Math.min(limit, 100), skip: offset });
      return records.map(mapRecord);
    },
    async note(_parent: unknown, { id }: { id: string }, ctx: GraphQLContext) {
      const tenantId = requireTenant(ctx);
      const record = await ctx.prisma.note.findFirst({ where: { id, tenantId } });
      return record ? mapRecord(record) : null;
    },
    async leads(_parent: unknown, { limit = 20, offset = 0 }: { limit?: number; offset?: number }, ctx: GraphQLContext) {
      const tenantId = requireTenant(ctx);
      const records = await ctx.prisma.lead.findMany({ where: { tenantId }, take: Math.min(limit, 100), skip: offset });
      return (await readableRecords(ctx, 'lead', records)).map(mapRecord);
    },
    async lead(_parent: unknown, { id }: { id: string }, ctx: GraphQLContext) {
      const tenantId = await assertReadableRecord(ctx, 'lead', id);
      const record = await ctx.prisma.lead.findFirst({ where: { id, tenantId } });
      return record ? mapRecord(record) : null;
    },
  },
  Mutation: {
    async createContact(_parent: unknown, { input }: { input: any }, ctx: GraphQLContext) {
      const tenantId = await assertCreatable(ctx, input);
      const record = await ctx.prisma.contact.create({ data: { ...input, tenantId } });
      return mapRecord(record);
    },
    async updateContact(_parent: unknown, { id, input }: { id: string; input: any }, ctx: GraphQLContext) {
      const tenantId = await assertWritableRecord(ctx, 'contact', id);
      const { count } = await ctx.prisma.contact.updateMany({ where: { id, tenantId }, data: input });
      if (count === 0) throw new Error('NOT_FOUND');
      return mapRecord(await ctx.prisma.contact.findFirst({ where: { id, tenantId } }));
    },
    async deleteContact(_parent: unknown, { id }: { id: string }, ctx: GraphQLContext) {
      const tenantId = await assertWritableRecord(ctx, 'contact', id);
      if (!ctx.jwt || !ctx.producer || !checkPermission(ctx.jwt.permissions ?? [], PERMISSIONS.CONTACTS.DELETE)) {
        throw new GraphQLError('Archive permission required', { extensions: { code: 'FORBIDDEN' } });
      }
      await createContactsService(ctx.prisma, ctx.producer).deleteContact(tenantId, id, ctx.jwt.sub, ctx.jwt.email);
      return true;
    },
    async createAccount(_parent: unknown, { input }: { input: any }, ctx: GraphQLContext) {
      const tenantId = await assertCreatable(ctx, input);
      if (input.code != null && (typeof input.code !== 'string' || input.code.length > 100)) {
        throw new GraphQLError('Account code cannot exceed 100 characters', { extensions: { code: 'BAD_USER_INPUT' } });
      }
      if (!ctx.jwt || !ctx.producer || !checkPermission(ctx.jwt.permissions ?? [], PERMISSIONS.ACCOUNTS.CREATE) ||
          (input.code?.trim() && !ctx.jwt.roles?.includes('SUPER_ADMIN'))) {
        throw new GraphQLError('Account creation or manual reference not permitted', { extensions: { code: 'FORBIDDEN' } });
      }
      const record = await createAccountsService(ctx.prisma,ctx.producer).createAccount(tenantId, input);
      return mapRecord(record);
    },
    async updateAccount(_parent: unknown, { id, input }: { id: string; input: any }, ctx: GraphQLContext) {
      const tenantId = await assertWritableRecord(ctx, 'account', id);
      if (!ctx.producer || !ctx.jwt) throw new GraphQLError('Account workflow unavailable');
      return mapRecord(await createAccountsService(ctx.prisma,ctx.producer).updateAccount(
        tenantId,id,input,ctx.jwt.sub,ctx.jwt.email,ctx.jwt.roles,
      ));
    },
    async deleteAccount(_parent: unknown, { id }: { id: string }, ctx: GraphQLContext) {
      const tenantId = await assertWritableRecord(ctx, 'account', id);
      if (!ctx.jwt || !ctx.producer || !checkPermission(ctx.jwt.permissions ?? [], PERMISSIONS.ACCOUNTS.DELETE)) {
        throw new GraphQLError('Archive permission required', { extensions: { code: 'FORBIDDEN' } });
      }
      await createAccountsService(ctx.prisma, ctx.producer).deleteAccount(tenantId, id, ctx.jwt.sub, ctx.jwt.email);
      return true;
    },
    async createDeal(_parent: unknown, { input }: { input: any }, ctx: GraphQLContext) {
      const tenantId = await assertCreatable(ctx, input);
      if ((input.status && input.status !== 'OPEN') || input.forecastCategory === 'CLOSED' ||
          (input.stageId && !(await ctx.prisma.stage.findFirst({
            where:{tenantId, id:input.stageId, pipelineId:input.pipelineId, isWon:false, isLost:false, deletedAt:null},
            select:{id:true},
          })))) throw new GraphQLError('Create a deal in an open stage of this pipeline.');
      const record = await ctx.prisma.deal.create({ data: { ...input, tenantId } });
      return mapRecord(record);
    },
    async updateDeal(_parent: unknown, { id, input }: { id: string; input: any }, ctx: GraphQLContext) {
      const tenantId = await assertWritableRecord(ctx, 'deal', id);
      // Use the same transition, evidence and field controls as REST.
      if (!ctx.producer || !ctx.jwt) throw new GraphQLError('Deal workflow unavailable');
      const patch = UpdateDealSchema.parse({
        ...input, expectedCloseDate: input.expectedCloseDate instanceof Date
          ? input.expectedCloseDate.toISOString() : input.expectedCloseDate,
      });
      return mapRecord(await createDealsService(ctx.prisma, ctx.producer).updateDeal(
        tenantId, id, patch, {userId:ctx.jwt.sub}, ctx.jwt.roles,
      ));
    },
    async deleteDeal(_parent: unknown, { id }: { id: string }, ctx: GraphQLContext) {
      const tenantId = await assertWritableRecord(ctx, 'deal', id);
      if (!ctx.jwt || !ctx.producer || !checkPermission(ctx.jwt.permissions ?? [], PERMISSIONS.DEALS.DELETE)) {
        throw new GraphQLError('Archive permission required', { extensions: { code: 'FORBIDDEN' } });
      }
      await createDealsService(ctx.prisma, ctx.producer).deleteDeal(tenantId, id, ctx.jwt.sub, ctx.jwt.email);
      return true;
    },
    async createActivity(_parent: unknown, { input }: { input: any }, ctx: GraphQLContext) {
      const tenantId = await assertCreatable(ctx, input);
      const record = await ctx.prisma.activity.create({ data: { ...input, tenantId } });
      return mapRecord(record);
    },
    async updateActivity(_parent: unknown, { id, input }: { id: string; input: any }, ctx: GraphQLContext) {
      const tenantId = await assertWritableRecord(ctx, 'activity', id);
      const { count } = await ctx.prisma.activity.updateMany({ where: { id, tenantId, ...activityVisibility() }, data: input });
      if (count === 0) throw new Error('NOT_FOUND');
      return mapRecord(await ctx.prisma.activity.findFirst({ where: { id, tenantId, ...activityVisibility() } }));
    },
    async deleteActivity(_parent: unknown, { id }: { id: string }, ctx: GraphQLContext) {
      const tenantId = await assertWritableRecord(ctx, 'activity', id);
      const { count } = await ctx.prisma.activity.deleteMany({ where: { id, tenantId, ...activityVisibility() } });
      if (count === 0) throw new Error('NOT_FOUND');
      return true;
    },
    async createPipeline(_parent: unknown, { input }: { input: any }, ctx: GraphQLContext) {
      const tenantId = pipelineAdminTenant(ctx, requireTenant(ctx));
      if (typeof input?.tenantId === 'string' && input.tenantId && input.tenantId !== tenantId) {
        throw new GraphQLError('A record cannot be created in another tenant', { extensions: { code: 'FORBIDDEN' } });
      }
      const record = await ctx.prisma.pipeline.create({ data: { ...input, tenantId } });
      return mapRecord(record);
    },
    async updatePipeline(_parent: unknown, { id, input }: { id: string; input: any }, ctx: GraphQLContext) {
      const tenantId = pipelineAdminTenant(ctx, requireTenant(ctx));
      const current = await ctx.prisma.pipeline.findFirst({where:{id,tenantId}});
      if (!current) throw new Error('NOT_FOUND');
      const data = regulated(current) || regulated(input) ? {...input,type:'regulated'} : input;
      const { count } = await ctx.prisma.pipeline.updateMany({ where: { id, tenantId }, data });
      if (count === 0) throw new Error('NOT_FOUND');
      return mapRecord(await ctx.prisma.pipeline.findFirst({ where: { id, tenantId } }));
    },
    async deletePipeline(_parent: unknown, { id }: { id: string }, ctx: GraphQLContext) {
      const tenantId = pipelineAdminTenant(ctx, requireTenant(ctx));
      const { count } = await ctx.prisma.pipeline.deleteMany({ where: { id, tenantId } });
      if (count === 0) throw new Error('NOT_FOUND');
      return true;
    },
    async createStage(_parent: unknown, { input }: { input: any }, ctx: GraphQLContext) {
      const tenantId = pipelineAdminTenant(ctx, requireTenant(ctx));
      if (typeof input?.tenantId === 'string' && input.tenantId && input.tenantId !== tenantId) {
        throw new GraphQLError('A record cannot be created in another tenant', { extensions: { code: 'FORBIDDEN' } });
      }
      const record = await ctx.prisma.stage.create({ data: { ...input, tenantId } });
      return mapRecord(record);
    },
    async updateStage(_parent: unknown, { id, input }: { id: string; input: any }, ctx: GraphQLContext) {
      const tenantId = pipelineAdminTenant(ctx, requireTenant(ctx));
      const { count } = await ctx.prisma.stage.updateMany({ where: { id, tenantId }, data: input });
      if (count === 0) throw new Error('NOT_FOUND');
      if (input.probability !== undefined) await invalidateListCache('deal', tenantId);
      return mapRecord(await ctx.prisma.stage.findFirst({ where: { id, tenantId } }));
    },
    async deleteStage(_parent: unknown, { id }: { id: string }, ctx: GraphQLContext) {
      const tenantId = pipelineAdminTenant(ctx, requireTenant(ctx));
      const { count } = await ctx.prisma.stage.deleteMany({ where: { id, tenantId } });
      if (count === 0) throw new Error('NOT_FOUND');
      return true;
    },
    async createNote(_parent: unknown, { input }: { input: any }, ctx: GraphQLContext) {
      const tenantId = requireTenant(ctx);
      if (typeof input?.tenantId === 'string' && input.tenantId && input.tenantId !== tenantId) {
        throw new GraphQLError('A record cannot be created in another tenant', { extensions: { code: 'FORBIDDEN' } });
      }
      const record = await ctx.prisma.note.create({ data: { ...input, tenantId } });
      return mapRecord(record);
    },
    async updateNote(_parent: unknown, { id, input }: { id: string; input: any }, ctx: GraphQLContext) {
      const tenantId = requireTenant(ctx);
      const { count } = await ctx.prisma.note.updateMany({ where: { id, tenantId }, data: input });
      if (count === 0) throw new Error('NOT_FOUND');
      return mapRecord(await ctx.prisma.note.findFirst({ where: { id, tenantId } }));
    },
    async deleteNote(_parent: unknown, { id }: { id: string }, ctx: GraphQLContext) {
      const tenantId = requireTenant(ctx);
      const { count } = await ctx.prisma.note.deleteMany({ where: { id, tenantId } });
      if (count === 0) throw new Error('NOT_FOUND');
      return true;
    },
    async createLead(_parent: unknown, { input }: { input: any }, ctx: GraphQLContext) {
      const tenantId = await assertCreatable(ctx, input);
      const record = await ctx.prisma.lead.create({ data: { ...input, tenantId } });
      return mapRecord(record);
    },
    async updateLead(_parent: unknown, { id, input }: { id: string; input: any }, ctx: GraphQLContext) {
      const tenantId = await assertWritableRecord(ctx, 'lead', id);
      const { count } = await ctx.prisma.lead.updateMany({ where: { id, tenantId }, data: input });
      if (count === 0) throw new Error('NOT_FOUND');
      return mapRecord(await ctx.prisma.lead.findFirst({ where: { id, tenantId } }));
    },
    async deleteLead(_parent: unknown, { id }: { id: string }, ctx: GraphQLContext) {
      const tenantId = await assertWritableRecord(ctx, 'lead', id);
      if (!ctx.jwt || !ctx.producer || !checkPermission(ctx.jwt.permissions ?? [], PERMISSIONS.LEADS.DELETE)) {
        throw new GraphQLError('Archive permission required', { extensions: { code: 'FORBIDDEN' } });
      }
      await createLeadsService(ctx.prisma, ctx.producer).deleteLead(tenantId, id, ctx.jwt.sub, ctx.jwt.email);
      return true;
    },
  },
  Contact: {
    async __resolveReference(reference: { id: string }, ctx: GraphQLContext) {
      const where: any = { id: reference.id };
      if (ctx.tenantId) where.tenantId = ctx.tenantId;
      const record = await ctx.prisma.contact.findFirst({ where });
      return record ? mapRecord(record) : null;
    },
  },
  Account: {
    async __resolveReference(reference: { id: string }, ctx: GraphQLContext) {
      const where: any = { id: reference.id };
      if (ctx.tenantId) where.tenantId = ctx.tenantId;
      const record = await ctx.prisma.account.findFirst({ where });
      return record ? mapRecord(record) : null;
    },
  },
  Deal: {
    async amount(record:{amount:number}, _args:unknown, ctx: GraphQLContext) {
      const tenantId = requireTenant(ctx);
      const hidden = await getReadBlockedFields(ctx.prisma, tenantId, 'deal',ctx.jwt?.roles ?? []);
      return hidden.has('amount') ? null : record.amount;
    },
    async __resolveReference(reference: { id: string }, ctx: GraphQLContext) {
      const where: any = { id: reference.id };
      if (ctx.tenantId) where.tenantId = ctx.tenantId;
      const record = await ctx.prisma.deal.findFirst({ where });
      return record ? mapRecord(record) : null;
    },
  },
  Activity: {
    async __resolveReference(reference: { id: string }, ctx: GraphQLContext) {
      const where: any = { id: reference.id };
      if (ctx.tenantId) where.tenantId = ctx.tenantId;
      const record = await ctx.prisma.activity.findFirst({ where: { ...where, ...activityVisibility() } });
      return record ? mapRecord(record) : null;
    },
  },
  Pipeline: {
    async __resolveReference(reference: { id: string }, ctx: GraphQLContext) {
      const where: any = { id: reference.id };
      if (ctx.tenantId) where.tenantId = ctx.tenantId;
      const record = await ctx.prisma.pipeline.findFirst({ where });
      return record ? mapRecord(record) : null;
    },
  },
  Stage: {
    async __resolveReference(reference: { id: string }, ctx: GraphQLContext) {
      const where: any = { id: reference.id };
      if (ctx.tenantId) where.tenantId = ctx.tenantId;
      const record = await ctx.prisma.stage.findFirst({ where });
      return record ? mapRecord(record) : null;
    },
  },
  Note: {
    async __resolveReference(reference: { id: string }, ctx: GraphQLContext) {
      const where: any = { id: reference.id };
      if (ctx.tenantId) where.tenantId = ctx.tenantId;
      const record = await ctx.prisma.note.findFirst({ where });
      return record ? mapRecord(record) : null;
    },
  },
  Lead: {
    async __resolveReference(reference: { id: string }, ctx: GraphQLContext) {
      const where: any = { id: reference.id };
      if (ctx.tenantId) where.tenantId = ctx.tenantId;
      const record = await ctx.prisma.lead.findFirst({ where });
      return record ? mapRecord(record) : null;
    },
  },
};
