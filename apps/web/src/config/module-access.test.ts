import { expect, it, vi } from 'vitest';
import { accessDenied } from '../lib/access-denied';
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

it('keeps protected module queries behind the matching read grants', () => {
  const visible = (grants:string[]) => moduleAccess([], false, permission => grantsPermission(grants,permission));
  for (const [path,permission] of [
    ['/territories','settings:read'], ['/chatbot','settings:read'],
    ['/workflows','workflows:read'], ['/command-center','workflows:read'],
    ['/integrations','integrations:read'], ['/campaigns','campaigns:read'],
    ['/campaigns/attribution','campaigns:read'], ['/campaigns/segments','campaigns:read'],
    ['/campaigns/journeys','campaigns:read'],
  ] as const) {
    expect(visible([])(path)).toBe(false);
    expect(visible([permission])(path)).toBe(true);
  }
  expect(visible(['settings:read'])('/integrations')).toBe(false);
  for (const feature of ['campaigns','workflows']) {
    expect(visible([feature+':read'])('/'+feature+'/new')).toBe(false);
    expect(visible([feature+':read',feature+':create'])('/'+feature+'/new')).toBe(true);
  }
  expect(visible(['users:read','reports:read:team','deals:read:own'])('/planning')).toBe(false);
  expect(visible(['reports:read:own','deals:read:all'])('/planning')).toBe(false);
  expect(visible(['reports:read:team','deals:read:all'])('/planning')).toBe(true);
});

it('distinguishes resource refusals from outages and disabled providers', () => {
  expect(accessDenied({response:{status:403}})).toBe(true);
  expect(accessDenied({status:403})).toBe(true);
  expect(accessDenied({code:'FORBIDDEN'})).toBe(true);
  expect(accessDenied({response:{status:503}})).toBe(false);
  expect(accessDenied({status:503,code:'PROVIDER_DISABLED'})).toBe(false);
  expect(accessDenied({status:404})).toBe(false);
});

it('requires the grants used by the directory, portal and module detail routes', () => {
  const visible = (...grants:string[]) => moduleAccess([], false, p => grantsPermission(grants,p));
  expect(visible('users:read:own')('/org-chart')).toBe(false);
  expect(visible('reports:read:team','deals:read:team')('/org-chart')).toBe(true);
  expect(visible('contacts:read')('/contacts/one/portal')).toBe(false);
  expect(visible('contacts:read','settings:read')('/contacts/one/portal')).toBe(true);
  expect(visible()('/modules/inspections')).toBe(false);
  expect(visible('data:read')('/modules/inspections')).toBe(true);
  expect(visible('settings:read')('/status')).toBe(false);
});
