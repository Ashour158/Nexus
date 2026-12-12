import { GraphQLScalarType, Kind } from 'graphql';
import type { GraphQLContext } from './context.js';

const DateTimeScalar = new GraphQLScalarType({
  name: 'DateTime',
  description: 'DateTime scalar',
  parseValue(value) {
    if (typeof value === 'string' || typeof value === 'number') return new Date(value);
    return value;
  },
  serialize(value) {
    if (value instanceof Date) return value.toISOString();
    if (typeof value === 'string') return value;
    return null;
  },
  parseLiteral(ast) {
    if (ast.kind === Kind.STRING) return new Date(ast.value);
    return null;
  },
});

const JSONScalar = new GraphQLScalarType({
  name: 'JSON',
  description: 'JSON scalar',
  parseValue(value) {
    return value;
  },
  serialize(value) {
    return value;
  },
  parseLiteral(ast) {
    if (ast.kind === Kind.STRING) {
      try { return JSON.parse(ast.value); } catch { return null; }
    }
    return null;
  },
});

function tenantListWhere(ctx: GraphQLContext) {
  return ctx.tenantId ? { tenantId: ctx.tenantId } : {};
}

function tenantFirstWhere(id: string, ctx: GraphQLContext) {
  const where: any = { id };
  if (ctx.tenantId) where.tenantId = ctx.tenantId;
  return where;
}

function tenantUpdateWhere(id: string, ctx: GraphQLContext) {
  if (ctx.tenantId) return { id_tenantId: { id, tenantId: ctx.tenantId } };
  return { id };
}

/**
 * The verified tenant, or a refusal.
 *
 * CadenceStep and StepExecution carry no tenantId column and are the two entries in
 * this service's `skipModels`, so the Prisma tenant extension returns their calls
 * untouched: no WHERE, no tenant, no throw. A top-level `findMany` on them returned
 * every tenant's rows and `findUnique({ where: { id } })` returned any tenant's row
 * by id. Until the service is converted to the tenant-scoped client (which binds
 * app.current_tenant_id so the new derived policies actually fire), the read has to
 * be filtered through the parent, and a request with no verified tenant has to be
 * refused rather than filtered with nothing.
 */
function requireTenant(ctx: GraphQLContext): string {
  if (typeof ctx.tenantId !== 'string' || ctx.tenantId.length === 0) {
    throw new Error(
      'refused: CadenceStep and StepExecution are only readable through their parent ' +
        'and this request has no verified tenant to read through.'
    );
  }
  return ctx.tenantId;
}

/** A CadenceStep filter that goes through the owning template's tenant. */
function cadenceStepWhere(ctx: GraphQLContext, extra: Record<string, unknown> = {}) {
  return { ...extra, cadence: { tenantId: requireTenant(ctx) } };
}

/** A StepExecution filter that goes through the owning enrollment's tenant. */
function stepExecutionWhere(ctx: GraphQLContext, extra: Record<string, unknown> = {}) {
  return { ...extra, enrollment: { tenantId: requireTenant(ctx) } };
}

/** Refuse a mutation on a child row the verified tenant cannot see. */
async function requireVisibleCadenceStep(ctx: GraphQLContext, id: string) {
  const row = await ctx.prisma.cadenceStep.findFirst({ where: cadenceStepWhere(ctx, { id }) });
  if (!row) throw new Error('refused: no cadence step with that id in the verified tenant');
  return row;
}

async function requireVisibleStepExecution(ctx: GraphQLContext, id: string) {
  const row = await ctx.prisma.stepExecution.findFirst({ where: stepExecutionWhere(ctx, { id }) });
  if (!row) throw new Error('refused: no step execution with that id in the verified tenant');
  return row;
}

async function requireVisibleCadence(ctx: GraphQLContext, cadenceId: string) {
  const parent = await ctx.prisma.cadenceTemplate.findFirst({
    where: { id: cadenceId, tenantId: requireTenant(ctx) },
  });
  if (!parent) throw new Error('refused: no cadence template with that id in the verified tenant');
  return parent;
}

async function requireVisibleEnrollment(ctx: GraphQLContext, enrollmentId: string) {
  const parent = await ctx.prisma.cadenceEnrollment.findFirst({
    where: { id: enrollmentId, tenantId: requireTenant(ctx) },
  });
  if (!parent) throw new Error('refused: no cadence enrollment with that id in the verified tenant');
  return parent;
}

export const resolvers = {
  DateTime: DateTimeScalar,
  JSON: JSONScalar,
  Query: {
    async cadenceTemplates(_parent: unknown, { limit = 20, offset = 0 }: { limit?: number; offset?: number }, ctx: GraphQLContext) {
      return ctx.prisma.cadenceTemplate.findMany({ where: tenantListWhere(ctx), take: Math.min(limit, 100), skip: offset });
    },
    async cadenceTemplate(_parent: unknown, { id }: { id: string }, ctx: GraphQLContext) {
      return ctx.prisma.cadenceTemplate.findFirst({ where: tenantFirstWhere(id, ctx) });
    },
    async cadenceSteps(_parent: unknown, { limit = 20, offset = 0 }: { limit?: number; offset?: number }, ctx: GraphQLContext) {
      return ctx.prisma.cadenceStep.findMany({ where: cadenceStepWhere(ctx), take: Math.min(limit, 100), skip: offset });
    },
    async cadenceStep(_parent: unknown, { id }: { id: string }, ctx: GraphQLContext) {
      return ctx.prisma.cadenceStep.findFirst({ where: cadenceStepWhere(ctx, { id }) });
    },
    async cadenceEnrollments(_parent: unknown, { limit = 20, offset = 0 }: { limit?: number; offset?: number }, ctx: GraphQLContext) {
      return ctx.prisma.cadenceEnrollment.findMany({ where: tenantListWhere(ctx), take: Math.min(limit, 100), skip: offset });
    },
    async cadenceEnrollment(_parent: unknown, { id }: { id: string }, ctx: GraphQLContext) {
      return ctx.prisma.cadenceEnrollment.findFirst({ where: tenantFirstWhere(id, ctx) });
    },
    async stepExecutions(_parent: unknown, { limit = 20, offset = 0 }: { limit?: number; offset?: number }, ctx: GraphQLContext) {
      return ctx.prisma.stepExecution.findMany({ where: stepExecutionWhere(ctx), take: Math.min(limit, 100), skip: offset });
    },
    async stepExecution(_parent: unknown, { id }: { id: string }, ctx: GraphQLContext) {
      return ctx.prisma.stepExecution.findFirst({ where: stepExecutionWhere(ctx, { id }) });
    },
  },
  Mutation: {
    async createCadenceTemplate(_parent: unknown, { input }: { input: any }, ctx: GraphQLContext) {
      return ctx.prisma.cadenceTemplate.create({ data: input });
    },
    async updateCadenceTemplate(_parent: unknown, { id, input }: { id: string; input: any }, ctx: GraphQLContext) {
      return ctx.prisma.cadenceTemplate.update({ where: tenantUpdateWhere(id, ctx), data: input });
    },
    async deleteCadenceTemplate(_parent: unknown, { id }: { id: string }, ctx: GraphQLContext) {
      await ctx.prisma.cadenceTemplate.delete({ where: tenantUpdateWhere(id, ctx) });
      return true;
    },
    async createCadenceStep(_parent: unknown, { input }: { input: any }, ctx: GraphQLContext) {
      await requireVisibleCadence(ctx, String(input?.cadenceId ?? ''));
      return ctx.prisma.cadenceStep.create({ data: input });
    },
    async updateCadenceStep(_parent: unknown, { id, input }: { id: string; input: any }, ctx: GraphQLContext) {
      await requireVisibleCadenceStep(ctx, id);
      return ctx.prisma.cadenceStep.update({ where: { id }, data: input });
    },
    async deleteCadenceStep(_parent: unknown, { id }: { id: string }, ctx: GraphQLContext) {
      await requireVisibleCadenceStep(ctx, id);
      await ctx.prisma.cadenceStep.delete({ where: { id } });
      return true;
    },
    async createCadenceEnrollment(_parent: unknown, { input }: { input: any }, ctx: GraphQLContext) {
      return ctx.prisma.cadenceEnrollment.create({ data: input });
    },
    async updateCadenceEnrollment(_parent: unknown, { id, input }: { id: string; input: any }, ctx: GraphQLContext) {
      return ctx.prisma.cadenceEnrollment.update({ where: tenantUpdateWhere(id, ctx), data: input });
    },
    async deleteCadenceEnrollment(_parent: unknown, { id }: { id: string }, ctx: GraphQLContext) {
      await ctx.prisma.cadenceEnrollment.delete({ where: tenantUpdateWhere(id, ctx) });
      return true;
    },
    async createStepExecution(_parent: unknown, { input }: { input: any }, ctx: GraphQLContext) {
      await requireVisibleEnrollment(ctx, String(input?.enrollmentId ?? ''));
      return ctx.prisma.stepExecution.create({ data: input });
    },
    async updateStepExecution(_parent: unknown, { id, input }: { id: string; input: any }, ctx: GraphQLContext) {
      await requireVisibleStepExecution(ctx, id);
      return ctx.prisma.stepExecution.update({ where: { id }, data: input });
    },
    async deleteStepExecution(_parent: unknown, { id }: { id: string }, ctx: GraphQLContext) {
      await requireVisibleStepExecution(ctx, id);
      await ctx.prisma.stepExecution.delete({ where: { id } });
      return true;
    },
  },
  CadenceTemplate: {
    async steps(parent: any, _args: unknown, ctx: GraphQLContext) {
      return ctx.prisma.cadenceStep.findMany({ where: { cadenceId: parent.id } });
    },
    async enrollments(parent: any, _args: unknown, ctx: GraphQLContext) {
      return ctx.prisma.cadenceEnrollment.findMany({ where: { cadenceId: parent.id } });
    },
  },
  CadenceStep: {
    async cadence(parent: any, _args: unknown, ctx: GraphQLContext) {
      return ctx.prisma.cadenceTemplate.findUnique({ where: { id: parent.cadenceId } });
    },
  },
  CadenceEnrollment: {
    async cadence(parent: any, _args: unknown, ctx: GraphQLContext) {
      return ctx.prisma.cadenceTemplate.findUnique({ where: { id: parent.cadenceId } });
    },
    async executions(parent: any, _args: unknown, ctx: GraphQLContext) {
      return ctx.prisma.stepExecution.findMany({ where: { enrollmentId: parent.id } });
    },
  },
  StepExecution: {
    async enrollment(parent: any, _args: unknown, ctx: GraphQLContext) {
      return ctx.prisma.cadenceEnrollment.findUnique({ where: { id: parent.enrollmentId } });
    },
  },
};
