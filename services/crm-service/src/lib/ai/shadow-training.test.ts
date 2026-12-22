import { expect, it, vi } from 'vitest';
import { retrainModel } from './scoring.service.js';
import type { CrmPrisma } from '../../prisma.js';

it('withholds the newest cohort, leaves the active model in place and skips duplicate weekly runs', async () => {
  const findFirst = vi.fn().mockResolvedValueOnce(null).mockResolvedValue({ version: 1, trainedAt: new Date() });
  const findMany = vi.fn().mockResolvedValue(Array.from({ length: 50 }, (_, i) => ({
    status: i % 2 ? 'CONVERTED' : 'UNQUALIFIED', createdAt: new Date(Date.now() - i * 86400000),
    source: 'MANUAL', company: 'Example', score: i,
  })));
  const create = vi.fn();
  const updateMany = vi.fn();
  const aiModel = { findFirst, create, updateMany };
  const db = { aiModel, lead: { findMany }, $transaction: (f: (tx: unknown) => unknown) => f({ aiModel }) } as unknown as CrmPrisma;
  expect(await retrainModel(db,'tenant','lead_conversion','candidate')).toMatchObject({ trained: true, sampleSize: 40 });
  expect(create.mock.calls[0]?.[0].data).toMatchObject({ tenantId:'tenant', isActive:false, metrics: {
    holdout: 10, holdoutBrier: expect.any(Number), holdoutAccuracy: expect.any(Number),
  }});
  expect(updateMany).not.toHaveBeenCalled();
  expect((await retrainModel(db,'tenant','lead_conversion','candidate')).trained).toBe(false);
  expect(findMany).toHaveBeenCalledTimes(1);
});
