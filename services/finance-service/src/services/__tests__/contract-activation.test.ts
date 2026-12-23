import { expect, it, vi } from 'vitest';
import { createContractsService } from '../contracts.service.js';

it('requires an independent signer and blocks generic activation', async () => {
  const contract = {
    findFirst: vi.fn().mockResolvedValue({
      ownerId: 'owner', customFields: { preparedBy: 'maker' },
      status: 'PENDING_SIGNATURE', currency: 'USD',
    }),
    update: vi.fn(),
  };
  const service = createContractsService({ contract } as never);
  await expect(service.updateContract('t', 'c', { status: 'ACTIVE' })).rejects.toThrow(/requires its own action/);
  for (const signedById of ['maker', 'owner']) {
    await expect(service.signContract('t', 'c', { signedById })).rejects.toThrow(/different authorized signer/);
  }
  expect(contract.update).not.toHaveBeenCalled();
});
