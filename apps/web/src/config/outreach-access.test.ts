import { expect, it } from 'vitest';
import { moduleAccess } from './navigation-visibility';
import { canEnroll, canReadTemplates, canWriteMail } from './outreach-access';
import { salesPageAllowed } from './sales-page-access';

const permissions = (...grants: string[]) => (grant: string) => grants.includes(grant);

it('aligns mail setup and Inbox visibility without granting template or write access', () => {
  const denied = moduleAccess(['MARKETING'], false, permissions('campaigns:read'));
  expect(denied('/settings/mail-accounts')).toBe(false);
  expect(denied('/inbox')).toBe(false);
  const viewer = permissions('settings:read');
  expect(moduleAccess([], false, viewer)('/settings/mail-accounts')).toBe(true);
  expect(canWriteMail(viewer)).toBe(false);
  expect(canReadTemplates(viewer)).toBe(true);
  const rep = permissions('mailboxes:manage');
  expect(moduleAccess([], false, rep)('/inbox')).toBe(true);
  expect(canWriteMail(rep)).toBe(true);
  expect(canReadTemplates(rep)).toBe(false);
});

it('limits quick enrollment to readable targets and requires both activity grants', () => {
  const leadOnly = permissions('activities:read', 'activities:create', 'leads:read');
  expect(canEnroll(leadOnly)).toBe(true);
  expect(canEnroll(leadOnly, 'CONTACT')).toBe(false);
  expect(canEnroll(leadOnly, 'LEAD')).toBe(true);
  expect(canEnroll(permissions('activities:create', 'contacts:read'))).toBe(false);
  expect(canEnroll(permissions('activities:read', 'contacts:read'))).toBe(false);
});

it('lets lead editors recover their own leads without exposing the shared bin', () => {
  expect(moduleAccess([], false, permissions('leads:read', 'leads:update'))('/recycle-bin')).toBe(true);
  expect(moduleAccess([], false, permissions('leads:read'))('/recycle-bin')).toBe(false);
  expect(moduleAccess([], false, permissions('data:read'))('/recycle-bin')).toBe(true);
});

it('distinguishes team sales managers from managers authorized for tenant-wide deduplication', () => {
  for (const path of ['/contacts/duplicates', '/accounts/duplicates']) {
    expect(salesPageAllowed(path, ['SALES_MANAGER'], false, permissions('contacts:read','accounts:read'))).toBe(false);
    expect(salesPageAllowed(path, ['MANAGER'], false, permissions())).toBe(true);
    expect(salesPageAllowed(path, ['SUPER_ADMIN'], true, permissions())).toBe(true);
  }
});
