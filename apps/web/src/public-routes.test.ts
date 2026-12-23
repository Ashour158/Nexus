import { publishedDocuments } from '@nexus/shared-types';
import { NextRequest } from 'next/server';
import { describe, expect, it, vi } from 'vitest';

describe('Anonymous navigation', () => {
  it('opens only customer-facing paths without a CRM session', async () => {
    vi.stubEnv('NEXT_PUBLIC_DEV_AUTH_BYPASS', 'false');
    try {
      const { middleware } = await import('./middleware');
      const visit = (path: string) => middleware(new NextRequest('https://example.test' + path));
      for (const path of ['/customer', '/customer/', '/portal/c0000000000000000000valid', '/book/rep', '/deal-room/sample', '/schedule/rep', '/legal/privacy', '/legal/terms']) {
        expect((await visit(path)).status, path).toBe(200);
      }
      for (const path of ['/customer/private', '/book/rep/edit', '/portal/shared', '/portal/settings', '/settings/portal', '/settings/users', '/portal/a/b', '/dashboard', '/deals']) {
        const redirect = (await visit(path)).headers.get('location');
        expect(redirect, path).toContain('/login?redirect=');
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

it('requires a paired HTTPS publication and owner approval', () => {
  const publication = {
    NEXUS_PRIVACY_URL: 'https://policies.test/privacy', NEXUS_TERMS_URL: 'https://policies.test/terms',
  };
  expect(publishedDocuments(publication)).toBeNull();
  const approved = { ...publication, NEXUS_LEGAL_APPROVAL: 'revision-2' };
  expect(publishedDocuments(approved)).toEqual({ privacy: publication.NEXUS_PRIVACY_URL, terms: publication.NEXUS_TERMS_URL });
  for (const url of ['', 'http://policies.test/privacy', 'https://example.com/privacy', publication.NEXUS_TERMS_URL]) {
    expect(publishedDocuments({ ...approved, NEXUS_PRIVACY_URL: url })).toBeNull();
  }
});
