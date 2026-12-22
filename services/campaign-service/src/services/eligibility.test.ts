import { expect, it, vi } from 'vitest';
import { callInternalService } from '@nexus/service-utils';
import { checkAudience } from './eligibility.js';

vi.mock('@nexus/service-utils', async importOriginal => ({
  ...await importOriginal<typeof import('@nexus/service-utils')>(), callInternalService: vi.fn(),
}));

it('requires current consent and the matching destination, without sending', async () => {
  const member = { entityId: 'c1', entityType: 'CONTACT' as const, email: ' Buyer@example.test ' };
  const call = vi.mocked(callInternalService);
  for (const data of [{doNotEmail:true,email:member.email}, {email:member.email}, {doNotEmail:false,email:'other@example.test'}]) {
    call.mockResolvedValueOnce({data});
    await expect(checkAudience('t',[member])).rejects.toThrow(/verified/);
  }
  call.mockRejectedValueOnce({status:503});
  await expect(checkAudience('t',[member])).rejects.toThrow(/could not/);
  call.mockResolvedValueOnce({data:{email:'buyer@example.test',doNotEmail:false}});
  await expect(checkAudience('t',[member])).resolves.toBeUndefined();
});
