import { currentTenantScope } from '@nexus/service-utils';
import { it, expect, vi } from 'vitest';
import { createTicketsService } from '../services/tickets.service.js';

it('resolves unassigned SLA alerts in the correct tenant after commit', async () => {
  const scopes: (string | undefined)[] = [];
  const publish = vi.fn().mockResolvedValue(undefined);
  const db = {
    $queryRaw: async () => [{ tenant_id: 'one' }, { tenant_id: 'two' }],
    $transaction: async (work: (tx: unknown) => Promise<void>) => work(db),
    ticket: {
      findMany: async () => [{ id: 'overdue', tenantId: currentTenantScope()?.tenantId, slaPolicyId: 'policy',
        number: 'T1', assigneeId: null, firstResponseDueAt: new Date(1) }],
      updateMany: async () => ({ count: 1 }),
    },
    ticketEvent: { create: vi.fn() },
    slaPolicy: { findFirst: async () => {
      const scope = currentTenantScope()?.tenantId;
      scopes.push(scope);
      return { ownerId: scope + '-owner' };
    } },
  };
  const service = createTicketsService(db as never, { publish } as never);
  expect(await service.evaluateSlaBreaches()).toBe(2);
  expect(scopes).toEqual(['one', 'two']);
  for (const tenantId of ['one', 'two']) {
    expect(publish).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      tenantId, type: 'notification.requested',
      payload: expect.objectContaining({ recipientId: tenantId + '-owner' }),
    }));
  }
});
