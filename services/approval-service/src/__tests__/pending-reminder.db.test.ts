import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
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
