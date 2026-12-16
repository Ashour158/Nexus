import { describe, expect, it, vi } from 'vitest';
import {
  PromotionRefusedError,
  applyPromotion,
  approvePromotion,
  checkLayoutBreakageGuard,
  recordChange,
  requestPromotion,
  type PromotionPrisma,
} from '../promotion.service.js';

function makeInMemoryPrisma() {
  const envs = [
    { id: 'env_prod', tenantId: 't1', name: 'production', kind: 'production' },
    { id: 'env_sbx', tenantId: 't1', name: 'sandbox', kind: 'sandbox' },
  ];
  const changes: Array<Record<string, unknown>> = [];
  const promotions: Array<Record<string, unknown>> = [];
  const tables: Record<string, Array<Record<string, unknown>>> = {
    customFieldDefinition: [
      {
        id: 'cf_1',
        tenantId: 't1',
        entityType: 'deal',
        name: 'Region Tier',
        apiKey: 'region_tier',
        fieldType: 'TEXT',
        isActive: true,
      },
    ],
    pageLayout: [
      {
        id: 'pl_1',
        tenantId: 't1',
        module: 'deal',
        name: 'Default Deal Layout',
        isActive: true,
        sections: [{ id: 's1', title: 'Overview', fields: ['name', 'region_tier'] }],
      },
    ],
    layoutRule: [
      {
        id: 'lr_1',
        tenantId: 't1',
        layoutId: 'pl_1',
        name: 'Require tier on enterprise',
        triggerField: 'region_tier',
        operator: 'eq',
        actions: [{ type: 'REQUIRE_FIELD', target: 'region_tier' }],
        isActive: true,
      },
    ],
    customModule: [],
    globalPicklistSet: [],
    relatedListConfig: [],
    validationRule: [],
  };

  let seq = 1;
  const makeDelegate = (tableName: string) => ({
    findFirst: vi.fn(async ({ where }: { where: Record<string, unknown> }) => {
      return (
        tables[tableName].find((row) =>
          Object.entries(where).every(([k, v]) => row[k] === v)
        ) ?? null
      );
    }),
    findMany: vi.fn(async ({ where = {} }: { where?: Record<string, unknown> }) => {
      return tables[tableName].filter((row) =>
        Object.entries(where).every(([k, v]) => row[k] === v)
      );
    }),
    create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
      const created = { id: `${tableName}_${seq++}`, ...data };
      tables[tableName].push(created);
      return created;
    }),
    update: vi.fn(async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
      const idx = tables[tableName].findIndex((r) => r.id === where.id);
      tables[tableName][idx] = { ...tables[tableName][idx], ...data };
      return tables[tableName][idx];
    }),
    upsert: vi.fn(async ({ where, create, update }: { where: Record<string, Record<string, unknown>>; create: Record<string, unknown>; update: Record<string, unknown> }) => {
      const keyObj = Object.values(where)[0] ?? {};
      const idx = tables[tableName].findIndex((row) =>
        Object.entries(keyObj).every(([k, v]) => row[k] === v)
      );
      if (idx >= 0) {
        tables[tableName][idx] = { ...tables[tableName][idx], ...update };
        return tables[tableName][idx];
      }
      const created = { id: `${tableName}_${seq++}`, ...create };
      tables[tableName].push(created);
      return created;
    }),
    updateMany: vi.fn(async () => ({ count: 1 })),
    deleteMany: vi.fn(async ({ where }: { where: Record<string, unknown> }) => {
      const before = tables[tableName].length;
      tables[tableName] = tables[tableName].filter(
        (row) => !Object.entries(where).every(([k, v]) => row[k] === v)
      );
      return { count: before - tables[tableName].length };
    }),
  });

  const prisma: Record<string, unknown> = {
    environment: {
      findMany: vi.fn(async () => envs),
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => data),
    },
    metadataChange: {
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        const row = { id: `chg_${seq++}`, createdAt: new Date(), ...data };
        changes.push(row);
        return row;
      }),
      findMany: vi.fn(async ({ where }: { where: Record<string, unknown> }) => {
        return changes.filter((c) => {
          if (where.tenantId && c.tenantId !== where.tenantId) return false;
          if (where.environmentId && c.environmentId !== where.environmentId) return false;
          if (where.status && c.status !== where.status) return false;
          if (where.id && typeof where.id === 'object' && 'in' in (where.id as Record<string, unknown>)) {
            const ids = (where.id as { in: string[] }).in;
            if (!ids.includes(String(c.id))) return false;
          }
          return true;
        });
      }),
      updateMany: vi.fn(async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
        let count = 0;
        for (const c of changes) {
          const ids = (where.id as { in?: string[] } | undefined)?.in;
          if (!ids || ids.includes(String(c.id))) {
            Object.assign(c, data);
            count++;
          }
        }
        return { count };
      }),
    },
    metadataPromotion: {
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        const row = { id: `promo_${seq++}`, requestedAt: new Date(), ...data };
        promotions.push(row);
        return row;
      }),
      findFirst: vi.fn(async ({ where }: { where: Record<string, unknown> }) => {
        return promotions.find((p) => p.id === where.id && p.tenantId === where.tenantId) ?? null;
      }),
      update: vi.fn(async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const idx = promotions.findIndex((p) => p.id === where.id);
        promotions[idx] = { ...promotions[idx], ...data };
        return promotions[idx];
      }),
    },
    $transaction: async <T>(fn: (tx: PromotionPrisma) => Promise<T>) =>
      fn(prisma as unknown as PromotionPrisma),
  };

  for (const name of Object.keys(tables)) {
    prisma[name] = makeDelegate(name);
  }

  return { prisma: prisma as unknown as PromotionPrisma, tables };
}

describe('Promotion Layout-Breakage Guard & Expanded Promotable Types', () => {
  it('refuses promotion that deletes a customField still referenced by an active PageLayout or LayoutRule', async () => {
    const { prisma } = makeInMemoryPrisma();
    await recordChange(prisma, {
      tenantId: 't1',
      environment: 'sandbox',
      objectType: 'customField',
      operation: 'delete',
      before: { entityType: 'deal', apiKey: 'region_tier', name: 'Region Tier', fieldType: 'TEXT' },
    });

    await expect(
      requestPromotion(prisma, { tenantId: 't1', source: 'sandbox', requestedBy: 'alice' })
    ).rejects.toThrow(PromotionRefusedError);

    const violations = await checkLayoutBreakageGuard(prisma, 't1', [
      {
        objectType: 'customField',
        operation: 'delete',
        before: { entityType: 'deal', apiKey: 'region_tier' },
      },
    ]);
    expect(violations.length).toBeGreaterThanOrEqual(2);
    expect(violations.some((v) => v.includes('Default Deal Layout'))).toBe(true);
    expect(violations.some((v) => v.includes('Require tier on enterprise'))).toBe(true);
  });

  it('allows deleting a customField when the same promotion cleans up referencing PageLayout and LayoutRule', async () => {
    const { prisma } = makeInMemoryPrisma();

    await recordChange(prisma, {
      tenantId: 't1',
      environment: 'sandbox',
      objectType: 'customField',
      operation: 'delete',
      before: { entityType: 'deal', apiKey: 'region_tier', name: 'Region Tier', fieldType: 'TEXT' },
    });
    await recordChange(prisma, {
      tenantId: 't1',
      environment: 'sandbox',
      objectType: 'pageLayout',
      operation: 'update',
      before: {
        module: 'deal',
        name: 'Default Deal Layout',
        sections: [{ id: 's1', title: 'Overview', fields: ['name', 'region_tier'] }],
        isActive: true,
      },
      after: {
        module: 'deal',
        name: 'Default Deal Layout',
        sections: [{ id: 's1', title: 'Overview', fields: ['name'] }],
        isActive: true,
      },
    });
    await recordChange(prisma, {
      tenantId: 't1',
      environment: 'sandbox',
      objectType: 'layoutRule',
      operation: 'delete',
      before: {
        layoutId: 'pl_1',
        name: 'Require tier on enterprise',
        triggerField: 'region_tier',
        operator: 'eq',
        actions: [{ type: 'REQUIRE_FIELD', target: 'region_tier' }],
      },
    });

    const promo = await requestPromotion(prisma, {
      tenantId: 't1',
      source: 'sandbox',
      requestedBy: 'alice',
    });
    expect(promo.status).toBe('requested');
  });

  it('promotes customModule, globalSet, and relatedList cleanly end-to-end', async () => {
    const { prisma, tables } = makeInMemoryPrisma();

    await recordChange(prisma, {
      tenantId: 't1',
      environment: 'sandbox',
      objectType: 'customModule',
      operation: 'create',
      after: {
        apiName: 'site_visits',
        label: 'Site Visit',
        pluralLabel: 'Site Visits',
        description: 'Field engineering visits',
        icon: 'MapPin',
        isActive: true,
      },
    });
    await recordChange(prisma, {
      tenantId: 't1',
      environment: 'sandbox',
      objectType: 'globalSet',
      operation: 'create',
      after: {
        name: 'GCC_Regions',
        options: ['Riyadh', 'Jeddah', 'Dubai', 'Cairo'],
        isActive: true,
      },
    });
    await recordChange(prisma, {
      tenantId: 't1',
      environment: 'sandbox',
      objectType: 'relatedList',
      operation: 'create',
      after: {
        module: 'account',
        name: 'Site Visits',
        relatedModule: 'site_visits',
        displayFields: ['name', 'visit_date'],
        sortOrder: 1,
        isActive: true,
      },
    });

    const promo = await requestPromotion(prisma, {
      tenantId: 't1',
      source: 'sandbox',
      requestedBy: 'alice',
    });
    await approvePromotion(prisma, 't1', String(promo.id), 'bob');
    const applied = await applyPromotion(prisma, 't1', String(promo.id), 'bob');

    expect(applied.status).toBe('applied');
    expect(tables.customModule).toHaveLength(1);
    expect(tables.globalPicklistSet).toHaveLength(1);
    expect(tables.relatedListConfig).toHaveLength(1);
  });
});
