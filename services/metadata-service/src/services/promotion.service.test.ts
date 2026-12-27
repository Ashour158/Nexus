import { usageGuard } from '@nexus/service-utils';
/**
 * Environment promotion, against a real Postgres.
 *
 * These are the proofs that matter for this slice:
 *   - a metadata change made in sandbox can be promoted and read back in
 *     production;
 *   - a promotion with no approval is refused, and the requester cannot approve
 *     their own;
 *   - the diff names exactly the objects that move;
 *   - production drift after review is refused rather than overwritten;
 *   - a promotion can be reverted, and staged changes discarded.
 *
 * They need METADATA_DATABASE_URL. Without it they skip, so a CI job with no
 * database still passes instead of pretending to have tested this.
 */
import { vi, describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createMetadataPrisma } from '../prisma.js';
import { runInTenantScope } from '@nexus/service-utils';
import {
  applyPromotion,
  approvePromotion,
  computeDiff,
  discardChanges,
  recordChange,
  rejectPromotion,
  requestPromotion,
  revertPromotion,
  type PromotionPrisma,
} from './promotion.service.js';
import { ensureEnvironments } from './environment.service.js';

const hasDb = Boolean(process.env.METADATA_DATABASE_URL);
const suite = hasDb ? describe : describe.skip;

let prisma: ReturnType<typeof createMetadataPrisma>;
let db: PromotionPrisma;
let tenantId: string;

beforeAll(() => {
    vi.spyOn(usageGuard, 'check').mockResolvedValue({ allowed: true, limit: 5, used: 1, replay: false, warning: false });
  if (!hasDb) return;
  prisma = createMetadataPrisma();
  db = prisma as unknown as PromotionPrisma;
  tenantId = `test-env-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
});

afterAll(async () => {
  if (!hasDb) return;
  // Leave nothing behind in the test database.
  await runInTenantScope({ tenantId }, async () => {
    await prisma.metadataChange.deleteMany({ where: { tenantId } });
    await prisma.metadataPromotion.deleteMany({ where: { tenantId } });
    await prisma.customFieldDefinition.deleteMany({ where: { tenantId } });
    await prisma.validationRule.deleteMany({ where: { tenantId } });
    await prisma.pageLayout.deleteMany({ where: { tenantId } });
    await prisma.environment.deleteMany({ where: { tenantId } });
  });
  await prisma.$disconnect();
});

// The Prisma client carries a tenant extension: every model call needs the
// request's tenant in AsyncLocalStorage, exactly as a route would have it.
const itTenant = (name: string, fn: () => Promise<void>) =>
  it(name, () => runInTenantScope({ tenantId }, fn));

const field = (over: Record<string, unknown> = {}) => ({
  entityType: 'contact',
  name: 'Loyalty tier',
  apiKey: 'loyaltyTier',
  fieldType: 'text',
  options: [],
  required: false,
  showOnCard: false,
  position: 0,
  isActive: true,
  ...over,
});

suite('environment promotion', () => {
  itTenant('gives a tenant production and at least one non-production environment', async () => {
    const envs = await ensureEnvironments(db, tenantId);
    const names = envs.map((e) => e.name).sort();
    expect(names).toContain('production');
    expect(names).toContain('sandbox');
    expect(envs.find((e) => e.name === 'production')?.kind).toBe('production');
    expect(envs.find((e) => e.name === 'sandbox')?.kind).toBe('non_production');
  });

  itTenant('refuses a metadata change recorded directly in production', async () => {
    await expect(
      recordChange(db, { tenantId, environment: 'production', objectType: 'customField', operation: 'create', after: field() })
    ).rejects.toThrow(/production metadata changes only through a reviewed promotion/);
  });

  itTenant('promotes a sandbox change and reads it back in production', async () => {
    await recordChange(db, { tenantId, environment: 'sandbox', objectType: 'customField', operation: 'create', after: field() });

    const promotion = await requestPromotion(db, { tenantId, source: 'sandbox', requestedBy: 'user-requester' });
    expect(promotion.status).toBe('requested');

    // No approval yet: applying must be refused.
    await expect(applyPromotion(db, tenantId, String(promotion.id), 'user-approver')).rejects.toThrow(
      /only an approved promotion can be applied/
    );

    // The requester cannot approve their own promotion.
    await expect(approvePromotion(db, tenantId, String(promotion.id), 'user-requester')).rejects.toThrow(
      /requester cannot approve their own promotion/
    );

    await approvePromotion(db, tenantId, String(promotion.id), 'user-approver');
    const applied = await applyPromotion(db, tenantId, String(promotion.id), 'user-approver');
    expect(applied.status).toBe('applied');

    const inProduction = await prisma.customFieldDefinition.findFirst({
      where: { tenantId, entityType: 'contact', apiKey: 'loyaltyTier' },
    });
    expect(inProduction?.name).toBe('Loyalty tier');
  });

  itTenant('lists exactly the objects that move in the diff', async () => {
    await recordChange(db, {
      tenantId,
      environment: 'sandbox',
      objectType: 'customField',
      operation: 'update',
      after: field({ name: 'Loyalty tier (renamed)' }),
    });
    await recordChange(db, {
      tenantId,
      environment: 'sandbox',
      objectType: 'validationRule',
      operation: 'create',
      after: {
        objectType: 'contact',
        name: 'Email required',
        condition: { field: 'email', operator: 'is_empty' },
        requirement: { type: 'required' },
        errorMessage: 'Email is required',
        isActive: true,
      },
    });

    const promotion = await requestPromotion(db, { tenantId, source: 'sandbox', requestedBy: 'user-requester' });
    const diff = promotion.diff as Array<{ objectType: string; objectKey: string; fields: Array<{ field: string }> }>;
    expect(diff).toHaveLength(2);

    const fieldEntry = diff.find((d) => d.objectType === 'customField');
    expect(fieldEntry?.objectKey).toBe('contact.loyaltyTier');
    expect(fieldEntry?.fields.map((f) => f.field)).toEqual(['name']);

    const ruleEntry = diff.find((d) => d.objectType === 'validationRule');
    expect(ruleEntry?.objectKey).toBe('contact.Email required');

    // Rejected promotions release their changes back to pending.
    await rejectPromotion(db, tenantId, String(promotion.id), 'user-approver', 'not this week');
    const stillPending = await prisma.metadataChange.findMany({ where: { tenantId, status: 'pending' } });
    expect(stillPending.length).toBe(2);
  });

  itTenant('refuses to apply over production that drifted after review', async () => {
    const promotion = await requestPromotion(db, { tenantId, source: 'sandbox', requestedBy: 'user-requester' });
    await approvePromotion(db, tenantId, String(promotion.id), 'user-approver');

    // Someone edits production after the diff was reviewed.
    await prisma.customFieldDefinition.updateMany({
      where: { tenantId, apiKey: 'loyaltyTier' },
      data: { name: 'Changed behind the reviewer' },
    });

    await expect(applyPromotion(db, tenantId, String(promotion.id), 'user-approver')).rejects.toThrow(
      /production changed since this promotion was reviewed/
    );
  });

  itTenant('reverts an applied promotion and discards staged changes', async () => {
    // Clear the drift, then promote and apply cleanly.
    await prisma.customFieldDefinition.updateMany({ where: { tenantId, apiKey: 'loyaltyTier' }, data: { name: 'Loyalty tier' } });
    await prisma.metadataChange.deleteMany({ where: { tenantId, status: 'pending' } });
    await prisma.metadataPromotion.deleteMany({ where: { tenantId, status: { in: ['requested', 'approved'] } } });

    await recordChange(db, {
      tenantId,
      environment: 'sandbox',
      objectType: 'validationRule',
      operation: 'create',
      after: {
        objectType: 'contact',
        name: 'Phone required',
        condition: { field: 'phone', operator: 'is_empty' },
        requirement: { type: 'required' },
        errorMessage: 'Phone is required',
        isActive: true,
      },
    });
    const promotion = await requestPromotion(db, { tenantId, source: 'sandbox', requestedBy: 'user-requester' });
    expect(await discardChanges(db, tenantId, 'sandbox', 'user-requester')).toEqual({ discarded: 0 });
    await approvePromotion(db, tenantId, String(promotion.id), 'user-approver');
    await applyPromotion(db, tenantId, String(promotion.id), 'user-approver');

    const created = await prisma.validationRule.findFirst({ where: { tenantId, name: 'Phone required' } });
    expect(created).not.toBeNull();

    const reverted = await revertPromotion(db, tenantId, String(promotion.id), 'user-approver');
    expect(reverted.status).toBe('reverted');
    const gone = await prisma.validationRule.findFirst({ where: { tenantId, name: 'Phone required' } });
    expect(gone).toBeNull();

    await recordChange(db, {
      tenantId,
      environment: 'sandbox',
      objectType: 'customField',
      operation: 'update',
      after: field({ name: 'Never promoted' }),
    });
    const discarded = await discardChanges(db, tenantId, 'sandbox', 'user-requester');
    expect(discarded.discarded).toBeGreaterThan(0);
    const pending = await prisma.metadataChange.findMany({ where: { tenantId, status: 'pending' } });
    expect(pending).toHaveLength(0);
  });

  itTenant('captures the production inverse and refuses stale rollback and duplicate creation', async () => {
    const key = 'pilotSupportTier';
    const original = field({ apiKey: key });
    const saved = await prisma.customFieldDefinition.create({ data: { ...original, tenantId } });
    const stage = { tenantId, environment: 'sandbox', objectType: 'customField' };
    await expect(recordChange(db, { ...stage, operation: 'create', after: original })).rejects.toThrow(/already exists/);
    const draft = await recordChange(db, {
      ...stage, operation: 'update', before: field({ name: 'Untrusted value', apiKey: 'loyaltyTier' }),
      after: { ...original, name: 'Reviewed tier' },
    });
    expect(draft.before).toMatchObject({ name: original.name, apiKey: key });
    const proposal = await requestPromotion(db, {
      tenantId, source: 'sandbox', requestedBy: 'author', changeIds: [String(draft.id)],
    });
    const id = String(proposal.id);
    await approvePromotion(db, tenantId, id, 'reviewer');
    await applyPromotion(db, tenantId, id, 'reviewer');
    const where = { tenantId, id: saved.id };
    await prisma.customFieldDefinition.updateMany({ where, data: { name: 'Later revision' } });
    await expect(revertPromotion(db, tenantId, id, 'reviewer')).rejects.toThrow(/Production changed/);
    expect((await prisma.customFieldDefinition.findFirst({ where }))?.name).toBe('Later revision');
    await prisma.customFieldDefinition.updateMany({ where, data: { name: 'Reviewed tier' } });
    await revertPromotion(db, tenantId, id, 'reviewer');
    expect((await prisma.customFieldDefinition.findFirst({ where }))?.name).toBe(original.name);
  });

  itTenant('computes a diff without touching production', async () => {
    await recordChange(db, {
      tenantId,
      environment: 'sandbox',
      objectType: 'pageLayout',
      operation: 'create',
      after: { module: 'contact', name: 'Compact', sections: [{ title: 'Basics', fields: ['name'] }], isActive: true },
    });
    const changes = await prisma.metadataChange.findMany({ where: { tenantId, status: 'pending' } });
    const diff = await computeDiff(db, tenantId, changes as unknown as Array<Record<string, unknown>>);
    expect(diff[0].objectKey).toBe('contact.Compact');
    expect(diff[0].existsInProduction).toBe(false);
    const layouts = await prisma.pageLayout.findMany({ where: { tenantId } });
    expect(layouts).toHaveLength(0);
  });
});
