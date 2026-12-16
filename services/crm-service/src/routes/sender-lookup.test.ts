import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { normalizePhone, phoneCountry, phoneHash } from '../lib/phone.js';
import { ruleMatch, scoreContactPair } from '../services/dedup.service.js';
import { registerCrmInternalRoutes } from './internal.routes.js';

afterEach(() => { vi.unstubAllEnvs(); });

describe('canonical sender identity', () => {
  it('handles national trunks, international prefixes and strict invalid inputs', () => {
    vi.stubEnv('PHONE_COUNTRY_BY_TENANT', '{"gulf":"SA"}');
    expect(normalizePhone('055 123 4567', phoneCountry('gulf'))).toBe('+966551234567');
    expect(normalizePhone('+966 055 123 4567')).toBe('+966551234567');
    expect(normalizePhone('+20 010 1234 5678')).toBe('+201012345678');
    expect(normalizePhone('00201012345678')).toBe('+201012345678');
    expect(normalizePhone('wrong 010 1234 5678', 'EG')).toBeNull();
    expect(normalizePhone('555')).toBeNull();
    expect(phoneHash('one', '+201012345678')).not.toBe(phoneHash('two', '+201012345678'));
  });

  it('matches phone to mobile and rejects fuzzy phone approximations', () => {
    const a = { firstName: 'A', lastName: 'X', country: 'EG', phone: '01012345678' };
    expect(scoreContactPair(a, { firstName: 'B', lastName: 'Y', mobile: '+201012345678' })).toBe(1);
    expect(ruleMatch({ matchType: 'EXACT', matchFields: ['phone'] }, a, { phone: '+201012345678' })).toEqual({ score: 1 });
    expect(ruleMatch({ matchType: 'FUZZY', matchFields: ['phone'] }, a, { phone: '+201012345679' })).toBeNull();
  });

  it('requires service identity and a tenant, checks legacy phones and refuses ambiguous matches', async () => {
    vi.stubEnv('INTERNAL_SERVICE_TOKEN', 'test-token');
    const app = Fastify();
    const contact = { findMany: vi.fn().mockResolvedValue([{ id: 'person', country: 'EG', mobile: '01012345678' }]) };
    const lead = { findMany: vi.fn().mockResolvedValue([]) };
    await registerCrmInternalRoutes(app, { contact, lead } as never);
    const request = { method: 'POST' as const, url: '/api/v1/internal/contacts/resolve-sender', payload: { phoneE164: '+201012345678' } };
    const headers = { 'x-service-token': 'test-token', 'x-tenant-id': 'tenant' };
    try {
      expect((await app.inject(request)).statusCode).toBe(401);
      expect((await app.inject({ ...request, headers: { 'x-service-token': 'test-token' } })).statusCode).toBe(400);
      expect(contact.findMany).not.toHaveBeenCalled();
      expect((await app.inject({ ...request, headers })).json().data).toEqual({ outcome: 'found', contactId: 'person' });
      expect(contact.findMany.mock.calls[0]?.[0].where).toMatchObject({ tenantId: 'tenant', deletedAt: null, isActive: true });
      expect(lead.findMany.mock.calls[0]?.[0].where).toMatchObject({ tenantId: 'tenant', deletedAt: null, convertedAt: null });
      lead.findMany.mockResolvedValue([{ id: 'prospect', phone: '+201012345678' }]);
      expect((await app.inject({ ...request, headers })).json().data).toEqual({ outcome: 'ambiguous' });
    } finally { await app.close(); }
  });
});
