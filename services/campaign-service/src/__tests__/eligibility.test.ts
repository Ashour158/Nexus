import { expect, it, vi } from 'vitest';
import { checkAudience, ineligibleAddresses } from '../services/eligibility.js';

const lookup = vi.hoisted(() => vi.fn());
vi.mock('@nexus/service-utils', async importOriginal => ({
  ...await importOriginal<typeof import('@nexus/service-utils')>(), callInternalService: lookup,
}));

it('excludes unknown consent from preview and refuses the same add', async () => {
  const members = [{ entityType: 'CONTACT' as const, entityId: 'buyer', email: 'buyer@example.test' }];
  lookup.mockResolvedValue({ data: { email: members[0].email } });
  expect(await ineligibleAddresses('tenant', members)).toEqual(['buyer@example.test']);
  await expect(checkAudience('tenant', members)).rejects.toMatchObject({ code: 'AUDIENCE_INELIGIBLE' });
  lookup.mockResolvedValue({ data: { email: members[0].email, doNotEmail: false } });
  expect(await ineligibleAddresses('tenant', members)).toEqual([]);
  await expect(checkAudience('tenant', members)).resolves.toBeUndefined();
});
