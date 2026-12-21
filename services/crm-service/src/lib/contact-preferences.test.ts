import { expect, it, vi } from 'vitest';
import { outreachPreferences, retainRestrictions } from './contact-preferences.js';

const active = { channel: 'EMAIL', status: 'GRANTED', expiresAt: null, withdrawnAt: null };
it('resolves each channel and treats marketing withdrawal and expiry as restrictions', () => {
  expect(outreachPreferences({ consents: [active] }).doNotEmail).toBe(false);
  expect(outreachPreferences({ consents: [{ ...active, expiresAt: new Date(100) }] }, 100)).toMatchObject({
    doNotEmail: true, doNotCall: false,
  });
  expect(outreachPreferences({ consents: [{ ...active, channel: 'MARKETING', withdrawnAt: new Date() }] }))
    .toEqual({ doNotEmail: true, doNotCall: true, doNotSms: true, doNotWhatsApp: true });
});

it('keeps stricter merge choices without inheriting grants', async () => {
  const upsert = vi.fn();
  const data = { doNotEmail: false, doNotCall: false };
  await retainRestrictions({ consentRecord: { upsert } } as never, 't', 'survivor', [
    { doNotCall: true, consents: [active] },
    { doNotEmail: true, consents: [{ ...active, status: 'WITHDRAWN', channel: 'SMS' }] },
  ], data, 'seller');
  expect(data).toEqual({ doNotCall: true, doNotEmail: true });
  expect(upsert).toHaveBeenCalledOnce();
  expect(upsert.mock.calls[0][0].create).toMatchObject({ tenantId: 't', contactId: 'survivor', channel: 'SMS',
    status: 'WITHDRAWN', recordedBy: 'seller' });
});
