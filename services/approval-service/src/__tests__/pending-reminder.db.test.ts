import { randomUUID } from 'node:crypto';
import { createRequestsService } from '../services/requests.service.js';
import { expect, it, vi } from 'vitest';
import { createTenantScopedClient, runInTenantScope } from '@nexus/service-utils';
import { PrismaClient } from '../../../../node_modules/.prisma/approval-client/index.js';

const url = process.env.NEXUS_TEST_APPROVAL_APP_DATABASE_URL;
it.skipIf(!url)('schedules the active approval level and cancels on progression and deletion', async () => {
  const raw = new PrismaClient({ datasources: { db: { url } } });
  const db = createTenantScopedClient(raw);
  const tenantId = randomUUID();
  try {
    await runInTenantScope({ tenantId }, async () => {
      const policy = await db.approvalPolicy.create({ data: { tenantId, name: 'Discount', module: 'quote' } });
      const request = await db.approvalRequest.create({ data: {
        tenantId, policyId: policy.id, module: 'quote', recordId: 'example', requestedBy: 'rep',
      } });
      await db.approvalStep.createMany({ data: [
        { requestId: request.id, order: 2, approverId: 'finance' },
        { requestId: request.id, order: 1, approverId: 'sales' },
      ] });
      const active = async () => {
        const rows = await db.outboxMessage.findMany({ where: { tenantId, eventType: 'notification.requested' } });
        const payloads = rows.map(row => row.payload as { sourceId: string; version: string; userId: string | null });
        const latest = new Map(payloads.sort((a, b) => Number(a.version) - Number(b.version)).map(p => [p.sourceId, p.userId]));
        return [...latest.values()].filter(Boolean);
      };
      expect(await active()).toEqual(['sales']);
      await db.approvalStep.updateMany({ where: { requestId: request.id, order: 1 }, data: { status: 'APPROVED' } });
      await db.approvalRequest.update({ where: { id: request.id }, data: { currentStep: 2 } });
      expect(await active()).toEqual(['finance']);
      await db.approvalRequest.delete({ where: { id: request.id } });
      expect(await active()).toEqual([]);
    });
  } finally {
    await runInTenantScope({ tenantId }, async () => {
      await db.approvalRequest.deleteMany({ where: { tenantId } });
      await db.approvalPolicy.deleteMany({ where: { tenantId } });
      await db.outboxMessage.deleteMany({ where: { tenantId } });
    });
    await raw.$disconnect();
  }
});

it.skipIf(!url)('returns an expired delegated vote to the original approver without adding a quorum seat', async () => {
  const raw = new PrismaClient({ datasources: { db: { url } } });
  const db = createTenantScopedClient(raw);
  const tenantId = randomUUID();
  const svc = createRequestsService(db, { publish: vi.fn() } as never);
  try {
    await runInTenantScope({ tenantId }, async () => {
      const policy = await db.approvalPolicy.create({ data: {
        tenantId, name: 'Temporary coverage', module: 'quote', steps: [{ order: 1, canDelegate: true }],
      } });
      const req = await db.approvalRequest.create({ data: {
        tenantId, policyId: policy.id, module: 'quote', recordId: 'temporary', requestedBy: 'rep',
      } });
      await db.approvalStep.create({ data: { requestId: req.id, order: 1, approverId: 'manager' } });
      const mine = (id: string) => svc.listMyPendingRequests(tenantId, id, 1, 10);
      expect(await svc.delegate(tenantId, req.id, 'manager', 'rep')).toMatchObject({ error: 'INVALID_TARGET' });
      expect(await svc.delegate(tenantId, req.id, 'manager', 'backup')).toHaveProperty('request');
      expect((await mine('backup')).total).toBe(1);
      await db.approvalStep.updateMany({ where: { requestId: req.id, status: 'PENDING' }, data: { delegatedUntil: new Date(0) } });
      expect((await mine('backup')).total).toBe(0);
      expect((await mine('manager')).total).toBe(1);
      expect(await svc.approve(tenantId, req.id, 'backup')).toBeNull();
      expect(await svc.reject(tenantId, req.id, 'backup', 'stale')).toBeNull();
      expect(await svc.approve(tenantId, req.id, 'manager')).toMatchObject({ status: 'APPROVED' });
    });
  } finally {
    await runInTenantScope({ tenantId }, async () => {
      await db.approvalRequest.deleteMany({ where: { tenantId } });
      await db.approvalPolicy.deleteMany({ where: { tenantId } });
      await db.outboxMessage.deleteMany({ where: { tenantId } });
    });
    await raw.$disconnect();
  }
});
