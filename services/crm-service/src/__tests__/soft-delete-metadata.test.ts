import { expect, it } from 'vitest';
import { Prisma } from '../../../../node_modules/.prisma/crm-client/index.js';
import { applySoftDeleteFilter } from '../prisma.js';

it('filters only models with a real deletion timestamp and preserves explicit visibility', () => {
  for (const model of Prisma.dmmf.datamodel.models) {
    const input = { where: { tenantId: 'scope' } };
    const deleted = model.fields.some(field => field.name === 'deletedAt');
    expect(applySoftDeleteFilter(model.name, input), model.name).toEqual(
      deleted ? { where: { tenantId: 'scope', deletedAt: null } } : input,
    );
    expect(input.where).toEqual({ tenantId: 'scope' });
    const archived = { where: { deletedAt: { not: null } } };
    expect(applySoftDeleteFilter(model.name, archived)).toEqual(archived);
  }
});
