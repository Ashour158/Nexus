import { afterEach, expect, it, vi } from 'vitest';
import { usageGuard } from '@nexus/service-utils';
import { ensureEnvironments, type EnvironmentRow } from './environment.service.js';

afterEach(() => { vi.restoreAllMocks(); });

it('returns the winning rows on simultaneous first use without releasing the sandbox allowance', async () => {
  const rows = new Map<string, EnvironmentRow>();
  const environment = {
    findMany: async () => [...rows.values()],
    findFirst: async ({ where }: { where: { name: string } }) => rows.get(where.name) ?? null,
    create: async ({ data }: { data: Omit<EnvironmentRow, 'id'> }) => {
      if (rows.has(data.name)) throw Object.assign(new Error('Duplicate'), { code: 'P2002' });
      const row = { ...data, id: data.name };
      rows.set(data.name, row);
      return row;
    },
  };
  const check = vi.spyOn(usageGuard, 'check').mockResolvedValue({
    allowed: true, limit: 2, used: 1, replay: false, warning: false,
  });
  const [a, b] = await Promise.all([1, 2].map(() => ensureEnvironments({ environment }, 'tenant')));
  expect(a).toEqual(b);
  expect(rows.size).toBe(2);
  expect(check.mock.calls.every(([tenant, metric, key, operation]) =>
    tenant === 'tenant' && metric === 'sandboxes' && key === 'sandbox' && operation !== 'release')).toBe(true);
});

it('does not hide unrelated database errors', async () => {
  const failure = new Error('Database error');
  const environment = {
    findMany: async () => [],
    findFirst: vi.fn(),
    create: async () => { throw failure; },
  };
  await expect(ensureEnvironments({ environment }, 'tenant')).rejects.toBe(failure);
  expect(environment.findFirst).not.toHaveBeenCalled();
});
