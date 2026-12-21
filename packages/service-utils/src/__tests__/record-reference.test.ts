import { describe, expect, it } from 'vitest';
import { createdReference, recordSources } from '../record-reference.js';

const user = { tenantId: 'org', sub: 'owner' };
const success = { success: true, data: { id: 'one', tenantId: 'org', quoteNumber: 'Q-7', name: 'private' } };
describe('filing reference boundaries', () => {
  it('sends the source number without private record attributes', () => {
    expect(createdReference('finance-service', '/api/v1/quotes', user, success)).toEqual({
      tenantId: 'org',
      actorId: 'owner',
      entityType: 'QUOTE',
      entityId: 'one',
      sourceCode: 'Q-7',
    });
  });
  it('files the nested CPQ quote and rejects mismatched tenants', () => {
    const payload = { success: true, data: { quote: success.data, pricing: { id: 'other' } } };
    const read = () => createdReference('finance-service', '/api/v1/quotes', user, payload);
    expect(read()).toMatchObject({ entityId: 'one', sourceCode: 'Q-7' });
    payload.data.quote = { ...success.data, tenantId: 'another' };
    expect(read()).toBeUndefined();
  });
  it('covers each mapped collection and excludes actions, mismatched tenants and unsuccessful responses', () => {
    for (const [service, map] of recordSources)
      for (const [collection, [type]] of Object.entries(map)) {
        const path = (service === 'billing-service' ? '/api/v1/billing/' : '/api/v1/') + collection;
        expect(createdReference(service, path, user, success)?.entityType).toBe(type);
        expect(createdReference(service, path + '/one/approve', user, success)).toBeUndefined();
        expect(createdReference(service, path, { ...user, tenantId: 'elsewhere' }, success)).toBeUndefined();
        expect(createdReference(service, path, user, { ...success, success: false })).toBeUndefined();
        expect(createdReference(service, path, undefined, success)).toBeUndefined();
      }
  });
});
