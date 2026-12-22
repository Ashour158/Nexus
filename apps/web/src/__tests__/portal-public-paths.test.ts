import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { isPublicPath } from '../middleware';

/**
 * The customer portal page must be reachable without a session; the internal
 * portal branding screen must not be. Both are one segment under /portal, so the
 * public match is the token's cuid shape and this test is what keeps it that way.
 */
const TOKEN = '/portal/cjld3k9q10000abcd1234efgh';

describe('what middleware lets through without a session', () => {
  it('lets an anonymous customer reach a token page', () => {
    expect(isPublicPath('/customer')).toBe(true);
    expect(isPublicPath('/customer/settings')).toBe(false);
    expect(isPublicPath(TOKEN)).toBe(true);
    const link = '/portal/' + crypto.randomUUID();
    expect(isPublicPath(link)).toBe(true);
    expect(isPublicPath(link + '/settings')).toBe(false);
    expect(isPublicPath(link + 'x')).toBe(false);
    expect(isPublicPath(`${TOKEN}/`)).toBe(true);
  });

  it('does not publish the internal portal settings screen', () => {
    expect(isPublicPath('/portal/settings')).toBe(false);
    expect(isPublicPath('/portal/settings/branding')).toBe(false);
    expect(isPublicPath('/portal')).toBe(false);
  });

  it('does not publish anything else', () => {
    expect(isPublicPath('/dashboard')).toBe(false);
    expect(isPublicPath('/contacts/abc/portal')).toBe(false);
    expect(isPublicPath('/settings/portal')).toBe(false);
    // A cuid-shaped string outside /portal is still not public.
    expect(isPublicPath('/cjld3k9q10000abcd1234efgh')).toBe(false);
  });

  it('keeps the paths that were already public public', () => {
    expect(isPublicPath('/login')).toBe(true);
    expect(isPublicPath('/bff/portal/portal/cjld3k9q10000abcd1234efgh/accept')).toBe(true);
  });

  it('matches the token shape the schema actually generates', () => {
    // If PortalToken.token stops defaulting to cuid(), this matcher is wrong and
    // the public rule has to change with it. Fail here rather than publish a
    // page nobody meant to publish.
    const schema = readFileSync(
      resolve(__dirname, '../../../../services/portal-service/prisma/schema.prisma'),
      'utf8'
    );
    const portalToken = schema.slice(schema.indexOf('model PortalToken'));
    expect(portalToken).toMatch(/token\s+String\s+@unique\s+@default\(cuid\(\)\)/);
    // cuid(): leading "c", 24 lowercase alphanumerics.
    expect('cjld3k9q10000abcd1234efgh').toMatch(/^c[0-9a-z]{24}$/);
  });
});
