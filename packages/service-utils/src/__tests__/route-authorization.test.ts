import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  evaluateRouteAccess,
  resolveRouteRequirement,
  isAuthOnlyRoute,
  isRouteAuthorizationEnabled,
  AUTHORIZED_RESOURCES,
  PATH_SEGMENT_ALIASES,
} from '../route-authorization.js';
import { ROLE_PERMISSIONS } from '../rbac.js';

const perms = (role: string): string[] => ROLE_PERMISSIONS[role] ?? [];

it('routes seller statements and disputes without granting plan read or payroll permission', () => {
  const rep = perms('SALES_REP');
  expect(evaluateRouteAccess(rep, 'GET', '/api/v1/commission/statements').allowed).toBe(true);
  expect(evaluateRouteAccess(rep, 'POST', '/api/v1/commission/statements/one/dispute').allowed).toBe(true);
  expect(rep).not.toContain('commission:read');
  expect(rep).not.toContain('commission:pay');
});

describe('resolveRouteRequirement', () => {
  it('separates role catalog operations from user administration across both guards', () => {
    for (const url of ['/api/v1/roles', '/api/v1/roles/permissions/matrix', '/api/v1/roles/custom']) {
      expect(evaluateRouteAccess(['roles:read'], 'GET', url).allowed).toBe(true);
      for (const grant of ['users:*', 'roles:update', 'roles:read:own', 'roles:read:team']) {
        expect(evaluateRouteAccess([grant], 'GET', url).allowed).toBe(false);
      }
    }
    for (const [method, grant] of [['POST', 'create'], ['PATCH', 'update'], ['DELETE', 'delete']] as const) {
      const path = '/api/v1/roles' + (method === 'POST' ? '' : '/custom');
      expect(evaluateRouteAccess(['roles:' + grant], method, path).allowed).toBe(true);
      expect(evaluateRouteAccess(['roles:read', 'users:*'], method, path).allowed).toBe(false);
    }
    expect(evaluateRouteAccess(['roles:*'], 'PATCH', '/api/v1/users/actor/roles').allowed).toBe(false);
    expect(evaluateRouteAccess(['users:manage_roles'], 'PATCH', '/api/v1/users/actor/roles').allowed).toBe(true);
  });

  it('permits sales to advance a record without granting blueprint design access', () => {
    const run = '/api/v1/blueprints/records/:module/:recordId/transition';
    for (const role of ['SALES_REP', 'SALES_MANAGER']) {
      expect(evaluateRouteAccess(perms(role), 'POST', run).allowed).toBe(true);
      expect(evaluateRouteAccess(perms(role), 'POST', '/api/v1/blueprints/playbooks').allowed).toBe(false);
      expect(evaluateRouteAccess(perms(role), 'PATCH', '/api/v1/blueprints/transitions/x').allowed).toBe(false);
    }
    expect(evaluateRouteAccess(['blueprints:read'], 'POST', run).allowed).toBe(false);
  });

  it('maps a core CRM resource and its kind', () => {
    const req = resolveRouteRequirement('GET', '/api/v1/contacts/abc');
    expect(req.enforced).toBe(true);
    expect(req.kind).toBe('read');
    expect(req.resources).toEqual(['contacts']);
    expect(req.read).toContain('contacts:read');
    expect(req.write).toContain('contacts:delete');
  });

  it('treats POST/PATCH/PUT/DELETE as writes and GET/HEAD as reads', () => {
    for (const method of ['POST', 'PATCH', 'PUT', 'DELETE']) {
      expect(resolveRouteRequirement(method, '/api/v1/deals').kind).toBe('write');
    }
    for (const method of ['GET', 'HEAD', 'OPTIONS']) {
      expect(resolveRouteRequirement(method, '/api/v1/deals').kind).toBe('read');
    }
  });

  it('unions every resource named in a nested path', () => {
    const req = resolveRouteRequirement('GET', '/api/v1/deals/abc/notes');
    expect(req.resources.slice().sort()).toEqual(['deals', 'notes']);
  });

  it('resolves aliases used by sub-resource routes', () => {
    expect(resolveRouteRequirement('GET', '/api/v1/deal-line-items/x').resources).toEqual(['deals']);
    expect(resolveRouteRequirement('GET', '/api/v1/companies').resources).toEqual(['accounts']);
    expect(resolveRouteRequirement('POST', '/api/v1/bulk/contacts').resources).toContain('contacts');
  });

  it('is not enforced when no segment names a catalogue resource', () => {
    expect(resolveRouteRequirement('GET', '/api/v1/metadata/layouts').enforced).toBe(false);
    expect(resolveRouteRequirement('POST', '/api/v1/saved-views').enforced).toBe(false);
    expect(resolveRouteRequirement('GET', '/health').enforced).toBe(false);
  });

  it('ignores path params and query strings', () => {
    expect(resolveRouteRequirement('GET', '/api/v1/contacts/:id?expand=deals').resources).toEqual(['contacts']);
  });

  it('never maps an alias to a namespace that does not exist', () => {
    for (const [segment, namespace] of Object.entries(PATH_SEGMENT_ALIASES)) {
      expect(AUTHORIZED_RESOURCES, `alias ${segment} -> ${namespace}`).toContain(namespace);
    }
  });
});

describe('evaluateRouteAccess - role matrix', () => {
  it('lets a SUPER_ADMIN through on every enforced path', () => {
    for (const resource of AUTHORIZED_RESOURCES) {
      const decision = evaluateRouteAccess(perms('SUPER_ADMIN'), 'DELETE', `/api/v1/${resource}/x`);
      expect(decision.allowed, resource).toBe(true);
    }
  });

  it('stops a READ_ONLY seat from writing customer data', () => {
    for (const resource of ['contacts', 'accounts', 'deals', 'leads', 'quotes', 'activities', 'campaigns']) {
      const read = evaluateRouteAccess(perms('READ_ONLY'), 'GET', `/api/v1/${resource}/x`);
      const write = evaluateRouteAccess(perms('READ_ONLY'), 'POST', `/api/v1/${resource}/x`);
      expect(read.allowed, `${resource} read`).toBe(true);
      expect(write.allowed, `${resource} write`).toBe(false);
    }
  });

  it('lets a SALES_REP run the Monday core loop', () => {
    const flows: Array<[string, string]> = [
      ['GET', '/api/v1/contacts'],
      ['POST', '/api/v1/contacts'],
      ['PATCH', '/api/v1/contacts/abc'],
      ['POST', '/api/v1/accounts'],
      ['POST', '/api/v1/deals'],
      ['PATCH', '/api/v1/deals/abc/stage'],
      ['POST', '/api/v1/activities'],
      ['GET', '/api/v1/deals/abc/timeline'],
      ['POST', '/api/v1/bulk/contacts'],
      ['POST', '/api/v1/deals/abc/notes'],
    ];
    for (const [method, path] of flows) {
      expect(evaluateRouteAccess(perms('SALES_REP'), method, path).allowed, `${method} ${path}`).toBe(true);
    }
  });

  it('denies a principal with no permissions on every enforced path', () => {
    for (const method of ['GET', 'POST', 'DELETE']) {
      const decision = evaluateRouteAccess([], method, '/api/v1/contacts');
      expect(decision.allowed).toBe(false);
      expect(decision.enforced).toBe(true);
    }
  });

  it('honours scoped grants (own/team) as "can act at all"', () => {
    expect(evaluateRouteAccess(['deals:read:own'], 'GET', '/api/v1/deals').allowed).toBe(true);
    expect(evaluateRouteAccess(['deals:read:own'], 'POST', '/api/v1/deals').allowed).toBe(false);
  });

  it('allows a write on a resource whose catalogue has only read actions', () => {
    // analytics has no write action in PERMISSIONS; a write must not become
    // impossible for the roles that hold the read grant.
    expect(evaluateRouteAccess(['analytics:read'], 'POST', '/api/v1/analytics/x').allowed).toBe(true);
  });

  it('does not enforce on resources outside the catalogue', () => {
    const decision = evaluateRouteAccess([], 'POST', '/api/v1/saved-views');
    expect(decision.enforced).toBe(false);
    expect(decision.allowed).toBe(true);
  });
});

describe('isAuthOnlyRoute', () => {
  it('exempts self-service and platform endpoints', () => {
    expect(isAuthOnlyRoute('/api/v1/me')).toBe(true);
    expect(isAuthOnlyRoute('/api/v1/auth/change-password')).toBe(true);
    expect(isAuthOnlyRoute('/api/v1/graphql')).toBe(true);
    expect(isAuthOnlyRoute('/api/v1/contacts')).toBe(false);
    expect(isAuthOnlyRoute('/api/v1/meetings')).toBe(false);
  });
});

describe('isRouteAuthorizationEnabled', () => {
  const original = process.env.NEXUS_ROUTE_AUTHZ;
  afterEach(() => {
    if (original === undefined) delete process.env.NEXUS_ROUTE_AUTHZ;
    else process.env.NEXUS_ROUTE_AUTHZ = original;
  });
  beforeEach(() => {
    delete process.env.NEXUS_ROUTE_AUTHZ;
  });

  it('is on by default', () => {
    expect(isRouteAuthorizationEnabled()).toBe(true);
  });

  it('can be switched off for a rollback', () => {
    for (const value of ['off', 'OFF', '0', 'false', 'disabled']) {
      process.env.NEXUS_ROUTE_AUTHZ = value;
      expect(isRouteAuthorizationEnabled(), value).toBe(false);
    }
  });
});

it('keeps personal calendar access separate from integration administration', () => {
  const events = '/api/v1/integrations/calendar/events';
  const rep = ['activities:*'];
  expect(evaluateRouteAccess(rep, 'GET', events).allowed).toBe(true);
  expect(evaluateRouteAccess(rep, 'GET', '/api/v1/integrations/calendar/status').allowed).toBe(true);
  expect(evaluateRouteAccess(rep, 'GET', '/api/v1/integrations/catalog').allowed).toBe(false);
  expect(evaluateRouteAccess(['activities:read'], 'POST', events).allowed).toBe(false);
  expect(evaluateRouteAccess([], 'GET', events).allowed).toBe(false);
  expect(evaluateRouteAccess(rep, 'POST', events).allowed).toBe(true);
});

it('allows marketers only the campaign handoff, never general ticket access', () => {
  const route = '/api/v1/tickets/campaign-handoff';
  expect(evaluateRouteAccess(perms('MARKETING'), 'POST', route).allowed).toBe(true);
  expect(evaluateRouteAccess(['campaigns:read'], 'POST', route).allowed).toBe(false);
  for (const method of ['GET','PATCH','DELETE']) {
    expect(evaluateRouteAccess(perms('MARKETING'), method, route).allowed).toBe(false);
  }
  expect(evaluateRouteAccess(perms('MARKETING'), 'POST', '/api/v1/tickets').allowed).toBe(false);
});

it('routes contract reviewers to the support signal without granting any ticket browsing', () => {
  const route = '/api/v1/tickets/renewal-risk';
  expect(evaluateRouteAccess(perms('FINANCE'), 'GET', route + '?contractId=a').allowed).toBe(true);
  expect(evaluateRouteAccess(perms('CUSTOMER_SUCCESS'), 'GET', route).allowed).toBe(false);
  expect(evaluateRouteAccess(perms('FINANCE'), 'POST', route).allowed).toBe(false);
  expect(evaluateRouteAccess(perms('FINANCE'), 'GET', '/api/v1/tickets').allowed).toBe(false);
  expect(evaluateRouteAccess(perms('FINANCE'), 'GET', '/api/v1/tickets/t1/service-ledger').allowed).toBe(false);
});

it('allows finance to read only the contribution projection of a service ticket', () => {
  const path = '/api/v1/tickets/t-1/service-contribution';
  expect(evaluateRouteAccess(perms('FINANCE'), 'GET', path + '?page=1').allowed).toBe(true);
  for (const suffix of ['', '/history', '/service-ledger', '/service-contribution/detail']) {
    expect(evaluateRouteAccess(perms('FINANCE'), 'GET', '/api/v1/tickets/t-1' + suffix).allowed).toBe(false);
  }
  expect(evaluateRouteAccess(perms('FINANCE'), 'POST', path).allowed).toBe(false);
});

it('allows marketing suppression without granting general contact edits or consent grants', () => {
  const actor = perms('MARKETING');
  const path = '/api/v1/contacts/c/consents';
  expect(evaluateRouteAccess(actor, 'DELETE', path + '/MARKETING').allowed).toBe(true);
  expect(evaluateRouteAccess(actor, 'DELETE', path + '/EMAIL').allowed).toBe(false);
  expect(evaluateRouteAccess(actor, 'POST', path).allowed).toBe(false);
  expect(evaluateRouteAccess(actor, 'PATCH', '/contacts/c').allowed).toBe(false);
  expect(evaluateRouteAccess(perms('READ_ONLY'), 'DELETE', path + '/MARKETING').allowed).toBe(false);
});
