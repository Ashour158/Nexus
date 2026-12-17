import { describe, expect, it } from 'vitest';
import {
  API_SCOPES,
  checkToken,
  hashToken,
  hasScope,
  hashesMatch,
  looksLikeApiToken,
  mintToken,
  missingScopes,
  tokenLookupPrefix,
  validateScopes,
  type ApiTokenRecord,
} from '../api-tokens/token.js';
import { createInMemoryApiTokenStore } from '../api-tokens/store.js';

/**
 * Token primitives. The properties that matter: the plaintext is never stored,
 * scopes are additive grants (write does not imply read), and every rejection has
 * a specific reason so an integrator can fix it without guessing.
 */

function record(overrides: Partial<ApiTokenRecord> = {}): ApiTokenRecord {
  return {
    id: 'tok_1',
    tenantId: 'tenant_1',
    name: 'ERP',
    scopes: ['quotes:read'],
    tokenPrefix: 'abc',
    expiresAt: null,
    revokedAt: null,
    lastUsedAt: null,
    createdBy: 'user_1',
    ...overrides,
  };
}

describe('minting and hashing', () => {
  it('produces a prefixed token whose hash is stable and whose prefix is derived from it', () => {
    const minted = mintToken();
    expect(minted.token.startsWith('nx_live_')).toBe(true);
    expect(looksLikeApiToken(minted.token)).toBe(true);
    expect(hashToken(minted.token)).toBe(minted.tokenHash);
    expect(tokenLookupPrefix(minted.tokenHash)).toBe(minted.tokenPrefix);
    expect(minted.tokenHash).toHaveLength(64);
    // The plaintext never appears in the hash or the prefix.
    expect(minted.tokenHash).not.toContain(minted.token.slice(8));
    expect(minted.tokenPrefix).toHaveLength(12);
  });

  it('never mints the same token twice', () => {
    const tokens = new Set(Array.from({ length: 50 }, () => mintToken().token));
    expect(tokens.size).toBe(50);
  });

  it('rejects things that are not our tokens', () => {
    expect(looksLikeApiToken('')).toBe(false);
    expect(looksLikeApiToken('Bearer nx_live_short')).toBe(false);
    expect(looksLikeApiToken(undefined)).toBe(false);
    expect(looksLikeApiToken('nx_live_' + 'a'.repeat(40))).toBe(true);
  });

  it('compares hashes in constant time and rejects different lengths', () => {
    const hash = hashToken('nx_live_abc');
    expect(hashesMatch(hash, hashToken('nx_live_abc'))).toBe(true);
    expect(hashesMatch(hash, hashToken('nx_live_abd'))).toBe(false);
    expect(hashesMatch(hash, 'short')).toBe(false);
  });
});

describe('scopes', () => {
  it('grants only what was granted: write does not imply read', () => {
    expect(hasScope(['quotes:write'], 'quotes:write')).toBe(true);
    expect(hasScope(['quotes:write'], 'quotes:read')).toBe(false);
    expect(missingScopes(['quotes:write'], ['quotes:read'])).toEqual(['quotes:read']);
  });

  it('supports a resource wildcard and refuses the global wildcard', () => {
    expect(hasScope(['quotes:*'], 'quotes:read')).toBe(true);
    expect(hasScope(['quotes:*'], 'invoices:read')).toBe(false);
    expect(hasScope(['*'], 'invoices:read')).toBe(true);
    expect(validateScopes(['*'])[0]).toContain('Wildcard scope * is not allowed');
  });

  it('validates the catalogue', () => {
    expect(validateScopes([])).toEqual(['At least one scope is required']);
    expect(validateScopes(['quotes:read', 'invoices:write'])).toEqual([]);
    expect(validateScopes(['quotes:destroy'])[0]).toContain('Unknown scope');
    expect(API_SCOPES).toContain('quotes:write');
  });
});

describe('validity', () => {
  const minted = mintToken();

  it('accepts a live token with the right scope', () => {
    expect(
      checkToken({
        record: record(),
        presentedToken: minted.token,
        storedHash: minted.tokenHash,
        requiredScopes: ['quotes:read'],
      }).ok
    ).toBe(true);
  });

  it('rejects an unknown token', () => {
    const check = checkToken({ record: null, presentedToken: minted.token });
    expect(check).toMatchObject({ ok: false, rejection: 'UNKNOWN_TOKEN' });
  });

  it('rejects a token whose hash does not match the stored one', () => {
    const check = checkToken({
      record: record(),
      presentedToken: minted.token,
      storedHash: hashToken('nx_live_other'),
    });
    expect(check).toMatchObject({ ok: false, rejection: 'UNKNOWN_TOKEN' });
  });

  it('rejects a revoked token before complaining about scopes', () => {
    const check = checkToken({
      record: record({ revokedAt: new Date('2026-12-01T00:00:00Z'), scopes: [] }),
      presentedToken: minted.token,
      requiredScopes: ['quotes:read'],
    });
    expect(check.rejection).toBe('REVOKED');
  });

  it('rejects an expired token', () => {
    const check = checkToken({
      record: record({ expiresAt: new Date('2026-12-09T00:00:00Z') }),
      presentedToken: minted.token,
      now: new Date('2026-12-10T00:00:00Z'),
    });
    expect(check.rejection).toBe('EXPIRED');
  });

  it('accepts a token that expires later', () => {
    const check = checkToken({
      record: record({ expiresAt: new Date('2026-12-11T00:00:00Z') }),
      presentedToken: minted.token,
      now: new Date('2026-12-10T00:00:00Z'),
    });
    expect(check.ok).toBe(true);
  });

  it('rejects a token from another tenant', () => {
    const check = checkToken({
      record: record(),
      presentedToken: minted.token,
      tenantId: 'tenant_2',
    });
    expect(check.rejection).toBe('TENANT_MISMATCH');
  });

  it('names the missing scope', () => {
    const check = checkToken({
      record: record({ scopes: ['quotes:read'] }),
      presentedToken: minted.token,
      requiredScopes: ['quotes:read', 'invoices:read'],
    });
    expect(check).toMatchObject({ ok: false, rejection: 'INSUFFICIENT_SCOPE' });
    expect(check.message).toContain('invoices:read');
  });
});

describe('in-memory store', () => {
  it('stores only the hash, returns the plaintext once, and tracks usage', async () => {
    const store = createInMemoryApiTokenStore();
    const { record: created, token } = await store.create({
      tenantId: 'tenant_1',
      name: 'ERP',
      scopes: ['quotes:read'],
      createdBy: 'user_1',
    });

    expect(JSON.stringify(created)).not.toContain(token);
    const rows = store.rows();
    expect(rows[0]?.tokenHash).toBe(hashToken(token));
    expect(rows[0]?.tokenPrefix).toBe(tokenLookupPrefix(hashToken(token)));

    const found = await store.findByToken(token);
    expect(found?.id).toBe(created.id);
    expect(await store.findByToken('nx_live_' + 'x'.repeat(40))).toBeNull();

    await store.markUsed(created.tenantId, created.id, new Date('2026-12-10T10:00:00Z'));
    expect(store.rows()[0]?.lastUsedAt).toEqual(new Date('2026-12-10T10:00:00Z'));
  });

  it('scopes listing and revocation to the owning tenant', async () => {
    const store = createInMemoryApiTokenStore();
    const { record: mine } = await store.create({
      tenantId: 'tenant_1',
      name: 'ERP',
      scopes: ['quotes:read'],
    });
    await store.create({ tenantId: 'tenant_2', name: 'Other', scopes: ['quotes:read'] });

    expect(await store.list('tenant_1')).toHaveLength(1);
    expect(await store.revoke('tenant_2', mine.id)).toBeNull();
    expect((await store.revoke('tenant_1', mine.id))?.revokedAt).toBeInstanceOf(Date);
  });
});
