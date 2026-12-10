import { describe, expect, it } from 'vitest';
import Fastify from 'fastify';
import {
  API_VERSIONS,
  DEFAULT_API_VERSION,
  findVersion,
  normalizeVersion,
  publishedPolicy,
  registerApiVersionPolicy,
  type ApiVersionPolicy,
} from '../api-versioning.js';

/**
 * The versioning policy is enforced, not documented.
 *
 * These tests drive a real Fastify app through the hook: an unknown version is
 * refused before any handler runs, a deprecated one answers with the headers a
 * client needs to act on, a sunset one is gone, and the published table is the
 * same table the hook uses.
 */

async function appWith(versions: ApiVersionPolicy[] = API_VERSIONS) {
  const app = Fastify();
  await registerApiVersionPolicy(app, { versions });
  app.get('/api/v1/ext/thing', async (request) => ({
    success: true,
    version: (request as unknown as { apiVersion?: string }).apiVersion ?? null,
  }));
  app.get('/api/v1/quotes', async () => ({ success: true, internal: true }));
  await app.ready();
  return app;
}

describe('version normalisation', () => {
  it('accepts the shapes a caller will actually send', () => {
    expect(normalizeVersion('v1')).toBe('v1');
    expect(normalizeVersion('V1')).toBe('v1');
    expect(normalizeVersion('1')).toBe('v1');
    expect(normalizeVersion('v1.0')).toBe('v1');
    expect(normalizeVersion(' v2 ')).toBe('v2');
    expect(normalizeVersion(undefined)).toBeNull();
  });

  it('has exactly one current version in the table', () => {
    expect(API_VERSIONS.filter((v) => v.status === 'current')).toHaveLength(1);
    expect(findVersion(DEFAULT_API_VERSION)?.status).toBe('current');
  });
});

describe('the hook', () => {
  it('answers the current version and stamps it on the response', async () => {
    const app = await appWith();
    const res = await app.inject({ method: 'GET', url: '/api/v1/ext/thing' });
    expect(res.statusCode).toBe(200);
    expect(res.headers['x-nexus-api-version']).toBe('v1');
    expect(res.json().version).toBe('v1');
    await app.close();
  });

  it('accepts an explicit pin of a supported version', async () => {
    const app = await appWith();
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/ext/thing',
      headers: { 'x-nexus-api-version': 'v1' },
    });
    expect(res.statusCode).toBe(200);
    await app.close();
  });

  it('refuses an unknown version instead of quietly serving the current one', async () => {
    const app = await appWith();
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/ext/thing',
      headers: { 'x-nexus-api-version': 'v9' },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('UNSUPPORTED_API_VERSION');
    expect(res.json().supported).toContain('v1');
    expect(res.json().version).toBeUndefined();
    await app.close();
  });

  it('marks a deprecated version and announces its sunset date', async () => {
    const app = await appWith([
      {
        version: 'v1',
        status: 'deprecated',
        since: '2026-01-01',
        deprecatedAt: '2026-11-01',
        sunsetAt: '2027-06-01',
      },
      { version: 'v2', status: 'current', since: '2026-11-01' },
    ]);
    const res = await app.inject({ method: 'GET', url: '/api/v1/ext/thing' });
    expect(res.statusCode).toBe(200);
    expect(res.headers['deprecation']).toBe('true');
    expect(String(res.headers['sunset'])).toContain('2027');
    expect(res.headers['x-nexus-api-dependency']).toBeUndefined();
    await app.close();
  });

  it('refuses a sunset version with 410 and the table', async () => {
    const app = await appWith([
      { version: 'v1', status: 'sunset', since: '2026-01-01', sunsetAt: '2026-12-01' },
      { version: 'v2', status: 'current', since: '2026-12-01' },
    ]);
    const res = await app.inject({ method: 'GET', url: '/api/v1/ext/thing' });
    expect(res.statusCode).toBe(410);
    expect(res.json().error.code).toBe('API_VERSION_SUNSET');
    expect(res.json().current).toBe('v2');
    await app.close();
  });

  it('leaves the internal surface alone', async () => {
    const app = await appWith();
    const res = await app.inject({ method: 'GET', url: '/api/v1/quotes' });
    expect(res.statusCode).toBe(200);
    expect(res.headers['x-nexus-api-version']).toBeUndefined();
    await app.close();
  });
});

describe('the published policy', () => {
  it('publishes the same table the hook enforces, with the rules spelled out', () => {
    const policy = publishedPolicy();
    expect(policy.current).toBe('v1');
    expect(policy.supported).toContain('v1');
    expect(policy.versions[0].version).toBe('v1');
    expect(policy.rules.unknown).toContain('UNSUPPORTED_API_VERSION');
    expect(policy.rules.transport).toContain('X-Nexus-Api-Version');
  });

  it('hides a sunset version from the supported list but still lists it', () => {
    const policy = publishedPolicy([
      { version: 'v1', status: 'sunset', since: '2026-01-01', sunsetAt: '2026-12-01' },
      { version: 'v2', status: 'current', since: '2026-12-01' },
    ]);
    expect(policy.supported).toEqual(['v2']);
    expect(policy.versions.map((v) => v.version)).toEqual(['v1', 'v2']);
  });
});
