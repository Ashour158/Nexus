import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterEach, expect, it, vi } from 'vitest';
import type { FinancePrisma } from '../prisma.js';
import { dispatchAssets } from './desk-assets.worker.js';

const fixtures = JSON.parse(readFileSync(new URL('../../../../contracts/desk/assets.v1.json', import.meta.url), 'utf8'));
afterEach(() => vi.unstubAllEnvs());

it('sends the same signed enrollment, replacement, and return contract that Desk accepts', async () => {
  const tenantId = 'crm';
  const pair = {
    pairId: 'pair-1', epoch: 1, crmTenantId: tenantId, deskTenantId: 'desk', deskOrigin: 'https://assets.example.test',
    secret: 'fixture-only-test-credential-not-used-in-production', expiresAt: '2099-01-01T00:00:00.000Z',
    links: [{ confirmed: true, accountId: 'account-1', crmActors: ['seller'], scopes: ['units'] }],
  };
  vi.stubEnv('NEXUS_DESK_ASSETS', JSON.stringify([pair]));
  for (const fixture of fixtures) {
    const { payload } = fixture;
    const unit = {
      ...payload, id: payload.unitId, acceptedAt: new Date(payload.acceptedAt),
      warrantyUntil: new Date(payload.warrantyUntil), retiredAt: payload.action === 'RETURNED' ? new Date(payload.occurredAt) : null,
    };
    const job = {
      ...pair, ...payload, tenantId, actorId: fixture.actorId, id: payload.eventId, attempts: 0, status: 'PENDING',
    };
    const updateMany = vi.fn().mockResolvedValue({ count: 1 });
    const db = { deskUnitDispatch: { findMany: async () => [job], updateMany },
      deliveredUnit: { findFirst: async () => unit } } as unknown as FinancePrisma;
    const send = vi.fn().mockResolvedValue(Response.json({
      eventId: job.id, unitId: unit.id, status: payload.action === 'RETURNED' ? 'RETURNED' : 'ACTIVE', assetId: 'asset-1',
    }));
    expect(await dispatchAssets(db, tenantId, send)).toBe(0);
    const [url, options] = send.mock.calls[0];
    expect(url).toBe(pair.deskOrigin + '/api/v1/assets/crm/units');
    expect(options.headers['x-nexus-signature']).toBe(createHmac('sha256', pair.secret).update(options.body).digest('hex'));
    expect(JSON.parse(options.body)).toEqual({ ...fixture, issuedAt: expect.any(String), requestId: expect.any(String) });
    expect(updateMany.mock.calls[1][0].data.status).toBe('SENT');
  }
});
