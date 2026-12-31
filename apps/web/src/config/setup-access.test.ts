import { expect, it } from 'vitest';
import { setupAccess } from './setup-access';
it('guards direct settings links using the same rule as navigation', () => {
  const reader = setupAccess(['Catalog viewer'], false, p => p === 'roles:read');
  expect(reader.allowed('/settings/roles')).toBe(true);
  expect(reader.categories.flatMap(c => c.items).some(i => i.href === '/settings/roles')).toBe(true);
  expect(setupAccess([], false, p => p === 'users:manage_roles').allowed('/settings/roles')).toBe(false);
  const rep = setupAccess(['SALES_REP'], false, p => p === 'mailboxes:manage');
  expect(rep.allowed('/settings/mail-accounts')).toBe(true);
  expect(rep.allowed('/settings/users/123')).toBe(false);
  expect(rep.allowed('/settings/data-sharing')).toBe(false);
  expect(rep.categories.flatMap(c => c.items).every(i => rep.allowed(i.href))).toBe(true);
  expect(setupAccess(['ADMIN'], true, () => true).allowed('/settings/company/pipelines')).toBe(false);
  expect(setupAccess(['SUPER_ADMIN'], true, () => true).allowed('/settings/company/pipelines')).toBe(true);
});
