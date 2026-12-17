import { describe, expect, it } from 'vitest';
import {
  CreateAccountSchema, CreatePipelineSchema, ImportPreviewSchema, UpdateAccountSchema, UpdateActivitySchema,
  UpdateCodingRuleSchema, UpdateDealSchema, UpdateProductSchema, patchSchema,
} from '@nexus/validation';
import { z } from 'zod';

describe('Request validation compatibility', () => {
  it('retains defaults when creating a record without injecting them on a partial edit', () => {
    const name = 'Nile Foods';
    const created = CreateAccountSchema.parse({ name, ownerId: 'c000000000000000000000001' });
    expect(created).toMatchObject({ currency: 'USD', status: 'ACTIVE', tags: [], customFields: {} });
    expect(UpdateAccountSchema.parse({ name })).toStrictEqual({ name });
    expect(UpdateCodingRuleSchema.parse({ name })).toStrictEqual({ name });
    expect(UpdateDealSchema.parse({ version: 1 })).toStrictEqual({ version: 1 });
    expect(UpdateProductSchema.parse({ isActive: false })).toStrictEqual({ isActive: false });
  });

  it('requires at least one stage when creating a pipeline', () => {
    const name = 'Sales';
    expect(CreatePipelineSchema.safeParse({ name }).success).toBe(false);
    expect(CreatePipelineSchema.safeParse({ name, stages: [] }).success).toBe(false);
    const stages = [{ name: 'Discovery', order: 0 }];
    expect(CreatePipelineSchema.safeParse({ name, stages }).success).toBe(true);
  });

  it('validates submitted fields, explicit clears and nested defaults', () => {
    const update = patchSchema(z.object({
      children: z.array(z.object({ active: z.boolean().default(true) })).default([]),
    }).strict());
    expect(update.parse({})).toStrictEqual({});
    expect(update.parse({ children: [] })).toStrictEqual({ children: [] });
    expect(update.parse({ children: [{}] })).toStrictEqual({ children: [{ active: true }] });
    expect(update.safeParse({ unexpected: true }).success).toBe(false);
    expect(UpdateDealSchema.safeParse({ amount: -1 }).success).toBe(false);
  });

  it('retains string-keyed record validation and the error location', () => {
    const result = ImportPreviewSchema.safeParse({ fileBase64: 'YQ==', fieldMap: { name: 1 } });
    expect(result.success).toBe(false);
    expect(result.error?.issues[0]?.path).toEqual(['fieldMap', 'name']);
  });

  it('rejects an oversized attendee list before validating its elements', () => {
    const result = UpdateActivitySchema.safeParse({ attendees: new Array(501).fill(null) });
    expect(result.success).toBe(false);
    expect(result.error?.issues).toHaveLength(1);
    expect(result.error?.issues[0]).toMatchObject({ code: 'too_big', path: ['attendees'] });
  });
});
