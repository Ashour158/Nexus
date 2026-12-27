import { describe, expect, it, vi } from 'vitest';
import type { CrmPrisma } from '../../prisma.js';
import { createDedupService } from '../dedup.service.js';

function fixture(dismissed: boolean) {
  const shared = { firstName: 'Salma', lastName: 'Ali', email: 'salma@example.test', account: { name: 'Nile' } };
  const records = [{ recordId: 'b' }, { recordId: 'a' }];
  const db = {
    contact: { findMany: vi.fn().mockResolvedValue([{ id: 'a', ...shared }, { id: 'b', ...shared }]) },
    duplicateGroup: {
      findMany: vi.fn().mockResolvedValueOnce(dismissed ? [{ records }] : []).mockResolvedValue([]),
      deleteMany: vi.fn(),
      create: vi.fn().mockResolvedValue({ id: 'pair' }),
      findUnique: vi.fn().mockResolvedValue({ entityType: 'contact', status: 'pending', tenantId: 't', records }),
    },
  };
  return { db, svc: createDedupService(db as unknown as CrmPrisma) };
}

describe('Contact duplicate resolution', () => {
  it('loads the account relation and stores pending matches', async () => {
    const { db, svc } = fixture(false);
    db.duplicateGroup.findMany.mockResolvedValueOnce([{ id: 'previous' }]);
    await expect(svc.runContactScan('t')).resolves.toEqual({ groups: 1 });
    expect(db.contact.findMany.mock.calls[0][0].select.account).toBeTruthy();
    expect(db.duplicateGroup.deleteMany).toHaveBeenCalledWith({
      where: { tenantId: 't', entityType: 'contact', status: 'pending', id: { in: ['previous'] } },
    });
    expect(db.duplicateGroup.create).toHaveBeenCalledWith({ data: {
      tenantId: 't', entityType: 'contact', status: 'pending',
      records: { create: [
        { recordId: 'a', isMaster: true, score: expect.any(Number) },
        { recordId: 'b', isMaster: false, score: expect.any(Number) },
      ] },
    } });
  });

  it('keeps dismissed groups out of rescans regardless of record order', async () => {
    const { db, svc } = fixture(true);
    await expect(svc.runContactScan('t')).resolves.toEqual({ groups: 0 });
    expect(db.duplicateGroup.create).not.toHaveBeenCalled();
  });

  it('rejects a stale master or field source before any merge writes', async () => {
    const { svc } = fixture(false);
    await expect(svc.mergeContacts('t', 'pair', 'c', {}, 'u')).rejects.toThrow('selection');
    await expect(svc.mergeContacts('t', 'pair', 'a', { phone: { sourceId: 'c', value: '123' } }, 'u')).rejects.toThrow('selection');
  });
});
