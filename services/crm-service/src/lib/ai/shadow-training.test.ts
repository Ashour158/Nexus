import { expect, it, vi } from 'vitest';
import { retrainModel, rollbackModel } from './scoring.service.js';
import type { CrmPrisma } from '../../prisma.js';

it.each(['manual','candidate'] as const)('evaluates %s deal fits against the training rate without learning closed-stage values', async mode => {
  const findMany = vi.fn().mockResolvedValue(Array.from({ length: 50 }, (_, i) => {
    const won = i < 10 || i >= 30;
    const createdAt = new Date(Date.UTC(2026, 4, 30 - i));
    return { createdAt, stageEnteredAt:createdAt, updatedAt:createdAt, status:won ? 'WON' : 'LOST', probability:won ? 100 : 0 };
  }));
  const aiModel = { findFirst: vi.fn().mockResolvedValue(null), create: vi.fn(), updateMany: vi.fn().mockResolvedValue({ count: 0 }) };
  const db = { aiModel, deal: { findMany }, $transaction: (f: (tx: unknown) => unknown) => f({ aiModel }) } as unknown as CrmPrisma;
  const result = await retrainModel(db, 'tenant', 'deal_win', mode);
  expect(findMany).toHaveBeenCalledWith(expect.objectContaining({
    where: expect.objectContaining({ tenantId: 'tenant', isWorkspaceSample: false, deletedAt: null }),
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
  }));
  expect(result).toMatchObject({ trained: true, sampleSize: 40, metrics: {
    auc: 0.5, holdout: 10, holdoutPositiveRate: 1, positiveRate: 0.5, baselineBrier: 0.25,
  } });
  const saved = aiModel.create.mock.calls[0]![0].data;
  expect(saved.metrics).toMatchObject(result.metrics!);
  expect(result.activated).toBe(false);
  expect(saved.metrics.activationBlock).toContain('only one outcome');
  expect(saved.metrics.outcomeShift).toBe(0.5);
  expect(aiModel.updateMany).not.toHaveBeenCalled();
  expect(saved.isActive).toBe(false);
  expect(saved.coefficients).not.toHaveProperty('stageProbability');
  expect(saved.coefficients).not.toHaveProperty('stageProgress');
  expect(saved.coefficients).not.toHaveProperty('dealAgeDays');
  expect(saved.coefficients).not.toHaveProperty('activityRecency');
  expect(saved.coefficients).not.toHaveProperty('activityFrequency');
});

it.each([36, 37])('requires 30 mixed training outcomes after splitting %i labels', async count => {
  const findMany = vi.fn().mockResolvedValue(Array.from({length: count}, (_, i) => ({
    status: i < 7 || i % 2 === 0 ? 'CONVERTED' : 'UNQUALIFIED', createdAt: new Date(Date.UTC(2026, 3, 30 - i)),
    score: i < 7 ? 100 : 10,
  })));
  const aiModel = { findFirst: vi.fn().mockResolvedValue(null), create: vi.fn(), updateMany: vi.fn().mockResolvedValue({count:0}) };
  const db = { aiModel, lead: { findMany }, $transaction: (f: (tx: unknown) => unknown) => f({ aiModel }) } as unknown as CrmPrisma;
  const result = await retrainModel(db, 'tenant', 'lead_conversion');
  if (count === 36) {
    expect(result.trained).toBe(false);
    expect(aiModel.updateMany).not.toHaveBeenCalled();
  } else {
    expect(result).toMatchObject({sampleSize: 30, metrics: {holdout: 7, holdoutPositiveRate: 1}});
    expect(aiModel.create.mock.calls[0]![0].data.featureMeans.engagementScore).toBeCloseTo(0.1);
    expect(aiModel.create.mock.calls[0]![0].data.coefficients).not.toHaveProperty('activityCount');
  }
});

it('restores exactly the prior tenant version, refuses replay and cannot promote a candidate', async () => {
  const current = { kind: 'deal_win', version: 4, metrics: {mode:'manual', previousActiveId:'v2'} };
  const findFirst = vi.fn().mockResolvedValueOnce(current).mockResolvedValueOnce({id:'v2',version:2})
    .mockResolvedValueOnce(null).mockResolvedValueOnce(current).mockResolvedValueOnce({metrics:{mode:'candidate'}});
  const updateMany = vi.fn().mockResolvedValue({count:1});
  const count = vi.fn().mockResolvedValue(1);
  const db = { $transaction: (f: (tx: unknown) => unknown) => f({ aiModel: {findFirst,updateMany,count} }) } as unknown as CrmPrisma;
  const run = () => rollbackModel(db, 'tenant', 'v4','admin');
  expect(await run()).toEqual({kind:'deal_win', restoredVersion:2});
  expect(updateMany.mock.calls[0]![0].data.metrics.rolledBackBy).toBe('admin');
  expect(updateMany.mock.calls[1]![0].where).toEqual({tenantId:'tenant',kind:'deal_win',id:'v2',isActive:false});
  expect(await run()).toBeNull();
  expect(await run()).toBeNull();
  findFirst.mockResolvedValueOnce(current);
  count.mockResolvedValueOnce(2);
  expect(await run()).toBeNull();
  expect(updateMany).toHaveBeenCalledTimes(2);
});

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
