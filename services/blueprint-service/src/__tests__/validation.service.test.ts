import { describe, expect, it, vi } from 'vitest';
import { parseDuringConfig, validateDuring } from '../services/transition-rules.js';
import { createValidationService } from '../services/validation.service.js';

describe('createValidationService', () => {
  const input = { pipelineId: 'p1', fromStageId: 's1', toStageId: 's2', dealSnapshot: {} };

  it('blocks the transition if exit criteria cannot be read', async () => {
    const svc = createValidationService({
      stageTransitionRule: { findFirst: async () => null },
      playbookStage: { findFirst: async () => { throw Error('database unavailable'); } },
    } as never);
    await expect(svc.validateTransition(input)).rejects.toThrow('database unavailable');
  });

  it.each([null, '  ', false, [], 'Infinity'])('rejects invalid amounts (%j) and whitespace exit fields', async amount => {
    const svc = createValidationService({
      stageTransitionRule: { findFirst: async () => ({ rules: [{ type: 'min_value', field: 'amount', minValue: 0 }] }) },
      playbookStage: { findFirst: async () => ({ requiredFields: ['reason'], exitCriteria: [] }) },
    } as never);
    const result = await svc.validateTransition({ ...input, dealSnapshot: { amount, reason: '  ' } });
    expect(result.errors).toHaveLength(2);
    expect(result.valid).toBe(false);
  });

  it('requires explicit acknowledgements and own field values', () => {
    const config = parseDuringConfig({
      mandatoryFields: ['constructor', 'summary'], mandatoryActions: [{ id: 'called' }], checklist: [{ id: 'sent' }],
    });
    expect(validateDuring(config, { summary: '   ' }, { called: 'false', sent: 1 })).toHaveLength(4);
    expect(validateDuring(config, { summary: 'Ready', constructor: 'Rep' }, { called: true, sent: true })).toEqual([]);
  });

  it('returns valid when no transition rule exists', async () => {
    const prisma = {
      playbookStage: { findFirst: vi.fn().mockResolvedValue(null) },
      stageTransitionRule: {
        findFirst: vi.fn().mockResolvedValue(null),
      },
    } as never;
    const svc = createValidationService(prisma);
    const res = await svc.validateTransition({
      pipelineId: 'p1',
      fromStageId: 's1',
      toStageId: 's2',
      dealSnapshot: {},
    });
    expect(res).toEqual({ valid: true, errors: [] });
  });

  it('collects errors from failing rules', async () => {
    const prisma = {
      playbookStage: { findFirst: vi.fn().mockResolvedValue(null) },
      stageTransitionRule: {
        findFirst: vi.fn().mockResolvedValue({
          rules: [
            {
              type: 'min_value',
              field: 'amount',
              minValue: 100,
              errorMessage: 'Min 100',
            },
          ],
        }),
      },
    } as never;
    const svc = createValidationService(prisma);
    const res = await svc.validateTransition({
      pipelineId: 'p1',
      fromStageId: 's1',
      toStageId: 's2',
      dealSnapshot: { amount: 50 },
    });
    expect(res.valid).toBe(false);
    expect(res.errors).toContain('Min 100');
  });

  it('passes when snapshot satisfies rules', async () => {
    const prisma = {
      playbookStage: { findFirst: vi.fn().mockResolvedValue(null) },
      stageTransitionRule: {
        findFirst: vi.fn().mockResolvedValue({
          rules: [
            {
              type: 'required_field',
              field: 'amount',
              errorMessage: 'Amount required',
            },
            {
              type: 'min_value',
              field: 'amount',
              minValue: 100,
              errorMessage: 'Min 100',
            },
          ],
        }),
      },
    } as never;
    const svc = createValidationService(prisma);
    const res = await svc.validateTransition({
      pipelineId: 'p1',
      fromStageId: 's1',
      toStageId: 's2',
      dealSnapshot: { amount: 150 },
    });
    expect(res).toEqual({ valid: true, errors: [] });
  });
});
