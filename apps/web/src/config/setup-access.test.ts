import { expect, it } from 'vitest';
import { setupAccess } from './setup-access';
it('guards direct settings links using the same rule as navigation', () => {
  const rep = setupAccess(['SALES_REP'], false, p => p === 'mailboxes:manage');
  expect(rep.allowed('/settings/mail-accounts')).toBe(true);
  expect(rep.allowed('/settings/users/123')).toBe(false);
  expect(rep.allowed('/settings/data-sharing')).toBe(false);
  expect(rep.categories.flatMap(c => c.items).every(i => rep.allowed(i.href))).toBe(true);
  expect(setupAccess(['ADMIN'], true, () => true).allowed('/settings/company/pipelines')).toBe(false);
  expect(setupAccess(['SUPER_ADMIN'], true, () => true).allowed('/settings/company/pipelines')).toBe(true);
});
