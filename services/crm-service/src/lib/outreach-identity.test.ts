import { describe, expect, it, vi } from 'vitest';
import { contactDecision, emailKey, grant, suppressedLeads } from './outreach-identity.js';

describe('evidence and suppression', () => {
  const proof = { ...grant('one', 'CONTACT_FORM'), expiresAt: null, withdrawnAt: null };
  it('does not trust old, timestamped checkbox values or missing evidence', () => {
    const legacy = { gdprConsent: true, gdprConsentAt: new Date(), consents: [] };
    expect(contactDecision(legacy, false)).toMatchObject({ gdprConsent: false, doNotEmail: true });
    for (const row of [{...proof, source: ''}, {...proof, expiresAt: new Date(0)}, {...proof, withdrawnAt: new Date()}]) {
      expect(contactDecision({consents: [row]}, false).doNotEmail).toBe(true);
    }
    expect(contactDecision({consents: [proof]}, false).doNotEmail).toBe(false);
  });

  it('applies tenant scoped lead suppression across case and whitespace variants even with evidence', async () => {
    const findMany = vi.fn().mockResolvedValue([{id: 'lead', email: ' Buyer@example.test '}]);
    const address = emailKey('BUYER@example.TEST');
    const blocked = await suppressedLeads({lead: {findMany}} as never, 'one', [address]);
    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({tenantId:'one',doNotContact:true}),
    }));
    expect(contactDecision({consents:[proof]}, blocked.has(address))).toMatchObject({
      gdprConsent: false, doNotEmail:true, doNotCall:true, doNotSms:true, doNotWhatsApp:true,
    });
    expect(contactDecision({consents:[proof],doNotEmail:true}, false).doNotEmail).toBe(true);
  });
});
