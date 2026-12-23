import { expect, it, vi } from 'vitest';
import { moduleAccess } from './navigation-visibility';
vi.unmock('@/stores/auth.store');
import { grantsPermission } from '@/stores/auth.store';

it('keeps own-record pages visible without offering refused destinations', () => {
  const grants = ['deals:read:own', 'activities:*', 'analytics:read'];
  const visible = moduleAccess(['SALES_REP'], false, permission => grantsPermission(grants, permission));
  for (const path of ['/deals', '/reports', '/tasks', '/settings/account']) expect(visible(path)).toBe(true);
  for (const path of ['/invoices', '/planning', '/settings/migration', '/portal/settings']) expect(visible(path)).toBe(false);
});

it('does not offer the superadmin pipeline editor to another admin', () => {
  expect(moduleAccess(['ADMIN'], true, () => true)('/settings/company/pipelines')).toBe(false);
  expect(moduleAccess(['SUPER_ADMIN'], true, () => true)('/settings/company/pipelines')).toBe(true);
});
