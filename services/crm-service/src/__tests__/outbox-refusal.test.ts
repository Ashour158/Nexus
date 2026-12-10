import { describe, it, expect, vi } from 'vitest';
import { OutboxWriteRefusedError } from '@nexus/outbox';
import { publishMutationEvent } from '../prisma.js';

/**
 * The defect this pins down is not that the failure was logged badly. It is that
 * the call returned as if the event had been published, so a refused outbox row
 * looked exactly like a successful one and the events stopped without a sound.
 */
describe('crm publishMutationEvent', () => {
  const refusal = new OutboxWriteRefusedError('the database refused the outbox row');

  it('lets a refusal reach the caller instead of returning as success', async () => {
    const outbox = { publish: vi.fn().mockRejectedValue(refusal) };
    await expect(
      publishMutationEvent({} as never, outbox as never, 'Contact', 'create', { id: 'c1', tenantId: 'tenant-a' })
    ).rejects.toBeInstanceOf(OutboxWriteRefusedError);
  });

  it('still treats a transport failure as best-effort, because a broker blip is not a reason to fail a save', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const outbox = { publish: vi.fn().mockRejectedValue(Object.assign(new Error('ECONNREFUSED'), { code: 'P1001' })) };
    await expect(
      publishMutationEvent({} as never, outbox as never, 'Contact', 'create', { id: 'c1', tenantId: 'tenant-a' })
    ).resolves.toBeUndefined();
    expect(errorSpy).toHaveBeenCalled();
    errorSpy.mockRestore();
  });
});
