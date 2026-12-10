import { describe, expect, it } from 'vitest';
import { NextRequest } from 'next/server';
import { middleware } from '../middleware';

/**
 * The /bff rewrites in next.config.mjs map /bff/<domain>/:path* onto
 * http://<service>:<port>/api/v1/:path*, including each service's internal
 * surface. A browser-reachable /bff/crm/internal/... would be forwarded
 * verbatim, so anyone holding the shared service token could read across
 * tenants from the public web origin. These tests pin the edge refusal.
 */
function req(path: string): NextRequest {
  return new NextRequest(new URL(path, 'https://app.nexus-crm.io'), {
    headers: { cookie: 'nexus_session=present' },
  });
}

describe('middleware refuses the internal service surface', () => {
  it.each([
    '/bff/crm/internal/contacts/by-email?email=a@b.c',
    '/bff/finance/internal/approval/requests',
    '/bff/workflow/approval/internal/requests',
    '/bff/data/internal/recycle',
    '/bff/crm/Internal/contacts/by-email',
    '/bff/crm//internal/contacts/by-email',
    '/bff/crm/internal%2Fcontacts/by-email',
    '/bff/crm/internal%2fcontacts',
    '/bff/crm/%69nternal/contacts/by-email',
    '/bff/crm/internal/',
    '/bff/crm/internal?email=a@b.c',
    '/bff/crm/contacts/../internal/contacts',
    '/api/v1/internal',
    '/api/v1/internal/contacts/by-email',
    '/api/v1/internal/recycle?dry=1',
  ])('returns 404 for %s', async (path) => {
    const res = await middleware(req(path));
    expect(res.status).toBe(404);
    expect(res.headers.get('location')).toBeNull();
  });

  it('still serves the ordinary /bff path for the same domain', async () => {
    const res = await middleware(req('/bff/crm/contacts?limit=5'));
    expect(res.status).not.toBe(404);
  });

  it('does not refuse a legitimate route that merely contains the word', async () => {
    const res = await middleware(req('/bff/crm/internationalisation-settings'));
    expect(res.status).not.toBe(404);
  });

  it('keeps the admin internal-operations web route reachable', async () => {
    const res = await middleware(req('/api/admin/audit/internal-operations'));
    expect(res.status).not.toBe(404);
  });
});
