import { describe, it, expect, vi } from 'vitest';
import { OutboxWriteRefusedError } from '@nexus/outbox';
import { publishMutationEvent } from '../prisma.js';

/**
 * The defect this pins down is not that the failure was logged badly. It is that
 * the call returned as if the event had been published, so a refused outbox row
 * looked exactly like a successful one and the events stopped without a sound.
 */
describe('crm publishMutationEvent', () => {
  const refusal = new OutboxWriteRefusedError('OUTBOX_REFUSED topic=nexus.crm.contacts sqlstate=42501: refused', {
    sqlState: '42501',
  });

  it('lets a refusal reach the caller instead of returning as success', async () => {
    const outbox = { publish: vi.fn().mockRejectedValue(refusal) };
    const error = await publishMutationEvent({} as never, outbox as never, 'Contact', 'create', {
      id: 'c1',
      tenantId: 'tenant-a',
    }).catch((err: unknown) => err);

    expect(error).toBeInstanceOf(OutboxWriteRefusedError);
    // The message has to carry the answer, not only the stack: someone reading a
    // log line at 2am should see the marker, the model, the event and the SQLSTATE
    // without going hunting.
    const message = (error as Error).message;
    expect(message).toContain('OUTBOX_REFUSED');
    expect(message).toContain('model=Contact');
    expect(message).toContain('event=contact.created');
    expect(message).toContain('sqlstate=42501');
    expect((error as { code?: string }).code).toBe('OUTBOX_REFUSED');
    expect((error as { model?: string }).model).toBe('Contact');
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
