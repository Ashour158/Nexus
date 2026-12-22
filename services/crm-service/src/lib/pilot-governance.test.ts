import { describe, it, vi, expect } from 'vitest';
import type { CrmPrisma } from '../prisma.js';
import { validateCustomFields } from './custom-field-validation.js';
import { resolveAssignment } from './assignment.js';

describe('Pilot record policy', () => {
  it.each(['lead', 'deal', 'contact', 'account'] as const)(
    'validates required %s fields even on empty payloads',
    async (entity) => {
      const findMany = vi
        .fn()
        .mockResolvedValue([{ apiKey: 'region', fieldType: 'select', required: true, options: ['North'] }]);
      const db = { customFieldDefinition: { findMany } } as unknown as CrmPrisma;
      for (const input of [undefined, { region: ' ' }, { region: 'East' }])
        await expect(validateCustomFields(db, 'tenant', entity, input)).rejects.toThrow('Custom field');
      await validateCustomFields(db, 'tenant', entity, { region: 'North' });
      expect(findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { tenantId: 'tenant', entityType: entity, deletedAt: null, isActive: true },
        }),
      );
      findMany.mockRejectedValue(new Error('offline'));
      await expect(validateCustomFields(db, 'tenant', entity, {})).rejects.toThrow('offline');
    },
  );
  it('preview never advances the owner rotation', async () => {
    const update = vi.fn();
    const db = {
      assignmentRule: {
        findMany: vi
          .fn()
          .mockResolvedValue([
            { id: 'rule', strategy: 'ROUND_ROBIN', cursor: 1, assigneePool: ['first', 'second'] },
          ]),
        update,
      },
    } as unknown as CrmPrisma;
    expect(await resolveAssignment(db, 'tenant', 'lead', {}, true)).toEqual({
      userId: 'second',
      ruleId: 'rule',
      strategy: 'ROUND_ROBIN',
    });
    expect(update).not.toHaveBeenCalled();
    await resolveAssignment(db, 'tenant', 'lead', {});
    expect(update).toHaveBeenCalledTimes(1);
  });
});
