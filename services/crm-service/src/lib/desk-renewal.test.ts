import type { FastifyRequest } from 'fastify';
import { afterEach, expect, it, vi } from 'vitest';
import { CreateDealSchema } from '@nexus/validation';
import type { CrmPrisma } from '../prisma.js';
import { checkLegacyRenewal, renewalDealSchema } from './desk-renewal.js';

afterEach(() => { vi.unstubAllEnvs(); });

const id = 'cmy7jh98h0007kfgnvtubht0y';
const sale = { name: 'Renewal', ownerId: 'sales_manager', accountId: 'acme26', stageId: id, pipelineId: id };
const request = { user: { tenantId: 'one', sub: sale.ownerId, permissions: ['accounts:read'] } } as unknown as FastifyRequest;
const db = {} as CrmPrisma;

it('keeps shared deal validators strict while allowing the legacy shape only at the grant-aware route', () => {
  expect(CreateDealSchema.safeParse(sale).success).toBe(false);
  expect(renewalDealSchema.safeParse(sale).success).toBe(true);
  for (const key of ['stageId', 'pipelineId', 'campaignId']) {
    expect(renewalDealSchema.safeParse({ ...sale, [key]: sale.accountId }).success).toBe(false);
  }
  for (const bad of ['', ' buyer', 'a/b', 'x'.repeat(129), 'acme%26']) {
    for (const key of ['accountId', 'ownerId']) {
      expect(renewalDealSchema.safeParse({ ...sale, [key]: bad }).success).toBe(false);
    }
  }
});

it('does not couple standard CRM traffic to Desk service health', async () => {
  vi.stubEnv('NEXUS_DESK_BRIDGE', '{');
  await expect(checkLegacyRenewal(db, request, id, id)).resolves.toBeUndefined();
  await expect(checkLegacyRenewal(db, request, id)).resolves.toBeUndefined();
});

it('requires an active tenant grant when either the actor or account is a legacy identifier', async () => {
  vi.stubEnv('NEXUS_DESK_BRIDGE', '[]');
  for (const [account, owner] of [[sale.accountId, sale.ownerId], [id, sale.ownerId], [sale.accountId, id]] as const) {
    await expect(checkLegacyRenewal(db, request, account, owner)).rejects.toMatchObject({ statusCode: 403 });
  }
});
