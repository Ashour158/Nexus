import { usageGuard } from '@nexus/service-utils';
/**
 * Environments: every tenant has exactly one production environment and at
 * least one non-production environment. Metadata is only ever edited in a
 * non-production environment; production changes arrive through a promotion.
 */

import { NotFoundError } from '@nexus/service-utils';

export const PRODUCTION_ENV = 'production';
export const DEFAULT_SANDBOX_ENV = 'sandbox';

export interface EnvironmentRow {
  id: string;
  tenantId: string;
  name: string;
  kind: string;
  isDefault: boolean;
}

export interface EnvironmentClient {
  environment: {
    findMany(args: unknown): Promise<EnvironmentRow[]>;
    findFirst(args: unknown): Promise<EnvironmentRow | null>;
    create(args: unknown): Promise<EnvironmentRow>;
  };
}

/**
 * Idempotent: creates the two environments a tenant must have and returns the
 * full list. Safe to call on every request path that needs an environment.
 */
export async function ensureEnvironments(
  prisma: EnvironmentClient,
  tenantId: string
): Promise<EnvironmentRow[]> {
  const existing = await prisma.environment.findMany({
    where: { tenantId },
    orderBy: [{ kind: 'asc' }, { name: 'asc' }],
  });

  const has = (name: string) => existing.some((e) => e.name === name);
  const created: EnvironmentRow[] = [];
  // Recover inside allocate so a racing insert cannot release the winner's quota.
  async function ensureRow(name: string, kind: string, isDefault: boolean) {
    try {
      return await prisma.environment.create({ data: { tenantId, name, kind, isDefault } });
    } catch (error) {
      if ((error as { code?: string } | null)?.code !== 'P2002') throw error;
      const winner = await prisma.environment.findFirst({ where: { tenantId, name } });
      if (winner?.kind !== kind || winner.isDefault !== isDefault) throw error;
      return winner;
    }
  }

  if (!has(PRODUCTION_ENV)) {
    created.push(
      await ensureRow(PRODUCTION_ENV, 'production', true)
    );
  }
  if (!existing.some((e) => e.kind === 'non_production') && !has(DEFAULT_SANDBOX_ENV)) {
    created.push(
      await usageGuard.allocate(tenantId, 'sandboxes', DEFAULT_SANDBOX_ENV,
        () => ensureRow(DEFAULT_SANDBOX_ENV, 'non_production', false))
    );
  }

  return [...existing, ...created].sort(
    (a, b) => a.kind.localeCompare(b.kind) || a.name.localeCompare(b.name)
  );
}

export async function getEnvironment(
  prisma: EnvironmentClient,
  tenantId: string,
  name: string
): Promise<EnvironmentRow> {
  await ensureEnvironments(prisma, tenantId);
  const env = await prisma.environment.findFirst({ where: { tenantId, name } });
  if (!env) {
    throw new NotFoundError('environment', name);
  }
  return env;
}
