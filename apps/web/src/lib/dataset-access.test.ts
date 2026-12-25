import { expect, it, vi } from 'vitest';
import { mayListFields } from './dataset-access';

const { grantsPermission } = await vi.importActual<typeof import('../stores/auth.store')>('../stores/auth.store');
const grants = (...permissions: string[]) => (permission: string) => grantsPermission(permissions, permission);

it('avoids a default deal catalog request for team, own, read-only and unrelated roles', () => {
  for (const permission of ['deals:read:team', 'deals:read:own', 'campaigns:read']) {
    expect(mayListFields('deals', [], grants('analytics:read', permission))).toBe(false);
  }
  const viewer = grants('analytics:read', 'deals:read', 'activities:read');
  expect(mayListFields('revenue', ['READ_ONLY'], viewer)).toBe(false);
  expect(mayListFields('deals', ['READ_ONLY'], viewer)).toBe(false);
  expect(mayListFields('activities', ['READ_ONLY'], viewer)).toBe(true);
  expect(mayListFields('deals', [], grants('deals:read:all'))).toBe(false);
});

it('maps the alternate dataset names to the exact analytics-service grants', () => {
  const user = grants('analytics:read','billing:read','deals:read','commission:read','quotes:read');
  for (const dataset of ['subscriptions','revenue','commissions','orders'] as const) {
    expect(mayListFields(dataset, [], user)).toBe(true);
  }
  expect(mayListFields('activities', [], user)).toBe(false);
});
