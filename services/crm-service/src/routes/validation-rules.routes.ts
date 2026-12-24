import { isRecordField } from '../lib/field-catalog.js';
import { evalPredicate, requirementSatisfied } from '../lib/validation-rules.js';
import type { FastifyInstance } from 'fastify';
import type { JwtPayload } from '@nexus/shared-types';
import { PERMISSIONS, requirePermission, ValidationError } from '@nexus/service-utils';
import { z } from 'zod';
import type { Prisma } from '../../../../node_modules/.prisma/crm-client/index.js';
import type { CrmPrisma } from '../prisma.js';

const IdParam = z.object({ id: z.string().cuid() });

const Field = z.string().regex(/^[a-zA-Z][a-zA-Z0-9_]*(?:[.][a-zA-Z][a-zA-Z0-9_]*)*$/).max(120);
const Range = z.object({ min: z.number().finite().optional(), max: z.number().finite().optional() })
  .strict().refine(r => (r.min != null || r.max != null) && (r.min ?? -Infinity) <= (r.max ?? Infinity));
function validCondition(raw: unknown, depth = 0): boolean {
  if (depth > 5 || !raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const c = raw as Record<string, unknown>;
  if (Object.keys(c).length === 0) return true;
  for (const group of [c.and, c.or]) {
    if (Array.isArray(group)) return group.length > 0 && group.length <= 20 && group.every(v => validCondition(v, depth + 1));
  }
  if (c.not !== undefined) return validCondition(c.not, depth + 1);
  if (!Field.safeParse(c.field).success) return false;
  switch (c.op ?? c.operator) {
    case 'isNull': case 'isNotNull': return true;
    case 'exists': return typeof c.value === 'boolean';
    case 'in': return Array.isArray(c.value);
    case 'eq': case 'neq': return c.value !== undefined;
    case 'contains': return typeof c.value === 'string';
    case 'gt': case 'gte': case 'lt': case 'lte': return Number.isFinite(Number(c.value));
    default: return false;
  }
}
const CreateRuleBody = z.object({
  objectType: z.enum(['lead', 'deal', 'contact', 'account']),
  name: z.string().min(1).max(200),
  condition: z.record(z.string(), z.unknown()).refine(value => validCondition(value)),
  requirement: z.union([
    z.object({ requiredFields: z.array(Field).min(1).max(30) }).strict(),
    z.object({ field: Field, rule: z.union([z.literal('required'), Range]).optional() }).strict(),
  ]),
  errorMessage: z.string().min(1).max(1000),
});

// Use the same field names as write-time evaluation. Custom fields are
// nested under customFields and must be active in this tenant and module.
export async function validateRuleFields(prisma: CrmPrisma, tenantId: string, objectType: string,
  condition: unknown, requirement: unknown) {
  const fields = new Set<string>();
  function collect(raw: unknown) {
    if (!raw || typeof raw !== 'object') return;
    const item = raw as Record<string, unknown>;
    if (typeof item.field === 'string') fields.add(item.field);
    if (Array.isArray(item.requiredFields)) {
      for (const key of item.requiredFields) if (typeof key === 'string') fields.add(key);
    }
    for (const group of [item.and, item.or]) if (Array.isArray(group)) group.forEach(collect);
    if (item.not) collect(item.not);
  }
  collect(condition);
  collect(requirement);
  const custom: string[] = [];
  for (const field of fields) {
    if (/^customFields[.][a-zA-Z0-9_]+$/.test(field)) custom.push(field.slice('customFields.'.length));
    else if (!isRecordField(objectType, field)) throw new ValidationError(`Unknown ${objectType} field: ${field}`);
  }
  if (custom.length) {
    const rows = await prisma.customFieldDefinition.findMany({
      where: { tenantId, entityType: objectType, apiKey: { in: custom }, isActive: true, deletedAt: null },
      select: { apiKey: true },
    });
    const unknown = custom.find(key => !rows.some(row => row.apiKey === key));
    if (unknown) throw new ValidationError(`Unknown ${objectType} custom field: ${unknown}`);
  }
}

export async function registerValidationRulesRoutes(app: FastifyInstance, prisma: CrmPrisma): Promise<void> {
  await app.register(
    async (r) => {
      r.get(
        '/validation-rules',
        { preHandler: requirePermission(PERMISSIONS.SETTINGS.READ) },
        async (request, reply) => {
          // Read from this service's own ValidationRule table — the same store
          // that POST/validate/PATCH/DELETE below write to. (It previously
          // proxied to metadata-service, which both 500'd when METADATA_SERVICE_URL
          // was unset AND returned an empty list that never reflected rules
          // created here.)
          const jwt = request.user as JwtPayload;
          const { objectType } = request.query as { objectType?: string };
          const rules = await prisma.validationRule.findMany({
            where: {
              tenantId: jwt.tenantId,
              deletedAt: null,
              ...(objectType ? { objectType } : {}),
            },
            orderBy: { createdAt: 'asc' },
          });
          return reply.send({ success: true, data: rules });
        }
      );

      r.post(
        '/validation-rules',
        { preHandler: requirePermission(PERMISSIONS.SETTINGS.UPDATE) },
        async (request, reply) => {
          const parsed = CreateRuleBody.safeParse(request.body);
          if (!parsed.success) throw new ValidationError('Invalid body', parsed.error.flatten());
          const jwt = request.user as JwtPayload;
          const body = parsed.data;
          await validateRuleFields(prisma, jwt.tenantId, body.objectType, body.condition, body.requirement);
          const rule = await prisma.validationRule.create({
            data: {
              tenantId: jwt.tenantId,
              objectType: body.objectType,
              name: body.name,
              condition: body.condition as Prisma.InputJsonValue,
              requirement: body.requirement as Prisma.InputJsonValue,
              errorMessage: body.errorMessage,
            },
          });
          return reply.code(201).send({ success: true, data: rule });
        }
      );

      r.post(
        '/validation-rules/validate',
        { preHandler: requirePermission(PERMISSIONS.SETTINGS.READ) },
        async (request, reply) => {
          const jwt = request.user as JwtPayload;
          const body = request.body as { objectType?: string; payload?: Record<string, unknown> };
          if (!body.objectType?.trim()) {
            return reply.code(400).send({ success: false, error: { code: 'VALIDATION_ERROR', message: 'objectType required', requestId: request.id } });
          }
          const payload = (body.payload ?? {}) as Record<string, unknown>;
          const rules = await prisma.validationRule.findMany({
            where: { tenantId: jwt.tenantId, objectType: body.objectType, deletedAt: null, isActive: true },
            orderBy: { createdAt: 'asc' },
          });
          const violations = rules
            .filter((rule) => evalPredicate(rule.condition, payload) && !requirementSatisfied(rule.requirement, payload))
            .map((rule) => ({
              ruleId: rule.id,
              ruleName: rule.name,
              errorMessage: rule.errorMessage,
            }));
          return reply.send({
            success: true,
            data: {
              valid: violations.length === 0,
              objectType: body.objectType,
              rulesEvaluated: rules.length,
              violations,
              note: rules.length === 0 ? 'No active rules for this object type.' : undefined,
            },
          });
        }
      );

      r.patch(
        '/validation-rules/:id',
        { preHandler: requirePermission(PERMISSIONS.SETTINGS.UPDATE) },
        async (request, reply) => {
          const jwt = request.user as JwtPayload;
          const { id } = IdParam.parse(request.params);
          const rule = await prisma.validationRule.findFirst({
            where: { id, tenantId: jwt.tenantId, deletedAt: null },
          });
          if (!rule) return reply.code(404).send({ success: false, error: { code: 'NOT_FOUND', message: 'Not found', requestId: request.id } });
          const patch = CreateRuleBody.omit({ objectType: true }).partial()
            .extend({ isActive: z.boolean().optional() }).strict().safeParse(request.body);
          if (!patch.success) throw new ValidationError('Invalid rule changes', patch.error.flatten());
          if (patch.data.isActive !== false || patch.data.condition || patch.data.requirement) {
            await validateRuleFields(prisma, jwt.tenantId, rule.objectType,
              patch.data.condition ?? rule.condition, patch.data.requirement ?? rule.requirement);
          }
          const updated = await prisma.validationRule.update({
            where: { id, tenantId: jwt.tenantId, deletedAt: null },
            data: patch.data as Prisma.ValidationRuleUpdateInput,
          });
          return reply.send({ success: true, data: updated });
        }
      );

      r.delete(
        '/validation-rules/:id',
        { preHandler: requirePermission(PERMISSIONS.SETTINGS.UPDATE) },
        async (request, reply) => {
          const jwt = request.user as JwtPayload;
          const { id } = IdParam.parse(request.params);
          const rule = await prisma.validationRule.findFirst({
            where: { id, tenantId: jwt.tenantId, deletedAt: null },
          });
          if (!rule) return reply.code(404).send({ success: false, error: { code: 'NOT_FOUND', message: 'Not found', requestId: request.id } });
          await prisma.validationRule.update({ where: { id, tenantId: jwt.tenantId, deletedAt: null }, data: { deletedAt: new Date(), isActive: false } });
          return reply.send({ success: true });
        }
      );
    },
    { prefix: '/api/v1' }
  );
}
