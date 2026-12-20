#!/usr/bin/env node
// Only for disposable stacks. The two synthetic tenants are removed with the
// cold-start project's volumes, not by this script.
import { randomBytes } from 'node:crypto';

const auth = process.env.NEXUS_AUTH_SMOKE_AUTH_URL ?? 'http://127.0.0.1:3000';
const crm = process.env.NEXUS_AUTH_SMOKE_CRM_URL ?? 'http://127.0.0.1:3001';

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

async function request(base, method, path, { token, payload } = {}) {
  try {
    const response = await fetch(new URL(`/api/v1${path}`, base), {
      method,
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(payload ? { 'content-type': 'application/json' } : {}),
      },
      body: payload && JSON.stringify(payload),
    });
    return { status: response.status, body: await response.json().catch(() => undefined) };
  } catch (error) {
    throw new Error(`${method} ${path} did not complete (${error.name})`);
  }
}

function success(result, status, label) {
  assert(result.status === status && result.body?.success === true && result.body.data,
    `${label}: expected HTTP ${status} with success data, got HTTP ${result.status}`);
  return result.body.data;
}

function nexusClaims(token, label) {
  const parts = typeof token === 'string' ? token.split('.') : [];
  assert(parts.length === 3 && parts.every(Boolean), `${label}: no JWT returned`);
  let header, claims;
  try {
    header = JSON.parse(Buffer.from(parts[0], 'base64url'));
    claims = JSON.parse(Buffer.from(parts[1], 'base64url'));
  } catch {
    throw new Error(`${label}: unreadable JWT claims`);
  }
  assert(header?.alg === 'RS256' && typeof header.kid === 'string', `${label}: expected a Nexus RS256 token with a key ID`);
  assert(typeof claims?.tenantId === 'string' && claims.tenantId && typeof claims.sub === 'string' && claims.sub,
    `${label}: token lacks its tenant or subject`);
  return claims;
}

async function fixture(label) {
  const name = `auth-tenant-smoke-${label}-${randomBytes(8).toString('hex')}`;
  const credentials = { email: `${name}@smoke.invalid`, password: `Smoke-1!${randomBytes(24).toString('hex')}` };
  const registered = success(await request(auth, 'POST', '/auth/register', {
    payload: { ...credentials, companyName: name, firstName: 'Auth', lastName: 'Smoke' },
  }), 201, `tenant ${label} registration`);
  const signup = nexusClaims(registered.accessToken, `tenant ${label} registration`);
  const loggedIn = success(await request(auth, 'POST', '/auth/login', { payload: credentials }), 200,
    `tenant ${label} password login`);
  const token = loggedIn.accessToken;
  const claims = nexusClaims(token, `tenant ${label} password login`);
  assert(claims.tenantId === signup.tenantId && claims.sub === signup.sub,
    `tenant ${label} password login returned a different tenant or user from registration`);
  const rotated = success(await request(auth, 'POST', '/auth/refresh', {
    payload: { refreshToken: loggedIn.refreshToken },
  }), 200, 'tenant session refresh');
  const renewed = nexusClaims(rotated.accessToken, 'refreshed login');
  assert(renewed.tenantId === claims.tenantId && renewed.sub === claims.sub,
    'session rotation changed the tenant or user');
  return { name, token: rotated.accessToken, claims: renewed, credentials };
}

function denied(result, statuses, label) {
  const expectedCode = { 401: 'UNAUTHORIZED', 403: 'FORBIDDEN', 404: 'NOT_FOUND' };
  assert(statuses.includes(result.status) && result.body?.success === false &&
    result.body.error?.code === expectedCode[result.status] && result.body.data == null,
    `${label}: expected HTTP ${statuses.join(' or ')} without a row, got HTTP ${result.status}`);
  console.log(`${label}: denied (HTTP ${result.status})`);
}

async function smoke() {
  assert(process.env.NEXUS_AUTH_SMOKE_DISPOSABLE === '1',
    'refusing to create fixtures: use NEXUS_AUTH_SMOKE_DISPOSABLE=1 only on a disposable stack');
  for (const base of [auth, crm]) {
    const url = new URL(base);
    assert(url.protocol === 'http:' && url.hostname === '127.0.0.1' && !url.username && !url.password,
      'auth and CRM URLs must be direct loopback HTTP endpoints');
  }
  console.log('Auth mode: local email/password, Nexus RS256 session JWT verified by CRM. Stock Compose does not configure KEYCLOAK_URL in Auth, so Keycloak SSO cannot complete and issuer validation is not exercised, in either request-derived CI or pinned-hostname production mode.');
  console.log('Cold-start health covers declared healthchecks only. A container without one counts as ready when running; Keycloak has no declared healthcheck on stock Compose.');
  const a = await fixture('a');
  const b = await fixture('b');
  assert(a.claims.tenantId !== b.claims.tenantId && a.claims.sub !== b.claims.sub,
    'the two controls did not get distinct tenants and users');
  const account = success(await request(crm, 'POST', '/accounts', {
    token: a.token, payload: { name: a.name, ownerId: a.claims.sub },
  }), 201, 'tenant A account creation');
  assert(typeof account.id === 'string' && /^c[a-z0-9]{8,}$/i.test(account.id), 'tenant A account has no usable ID');
  const path = `/accounts/${account.id}`;
  const row = success(await request(crm, 'GET', path, { token: a.token }), 200, 'tenant A own-account read');
  assert(row.id === account.id && row.tenantId === a.claims.tenantId && row.name === a.name && row.ownerId === a.claims.sub,
    'tenant A own-account read returned a row that did not match the account, tenant, or owner');
  denied(await request(crm, 'GET', path), [401], 'Absent token');
  denied(await request(crm, 'GET', path, { token: b.token }), [403, 404], 'Tenant B token reading tenant A account');
  // Browser checks are opt-in for the disposable stack with a configured USD base.
  const web = process.env.NEXUS_FORECAST_SMOKE_WEB_URL;
  if (web) {
    const origin = new URL(web);
    assert(origin.hostname === '127.0.0.1' && origin.protocol === 'http:' && !origin.username && !origin.password,
      'Forecast smoke requires a loopback web origin');
    const create = async (route, payload) =>
      success(await request(crm, 'POST', route, { token: a.token, payload }), 201, route);
    const pipeline = await create('/pipelines', {
      name: a.name, stages: [{ name: 'Qualified', order: 0, probability: 40 }],
    });
    const deal = amount => create('/deals', {
      name: 'Renewal ' + amount, accountId: account.id, ownerId: a.claims.sub,
      pipelineId: pipeline.id, stageId: pipeline.stages[0].id, amount,
      currency: 'USD', expectedCloseDate: new Date().toISOString(), forecastCategory: 'PIPELINE',
    });
    await deal(1000);
    const target = await deal(5000);
    const { signInAndExerciseForecast } = await import('./forecast-journey.mjs');
    await signInAndExerciseForecast(origin.origin, a.credentials, target.id);
    denied(await request(crm, 'GET', '/deals/' + target.id, { token: b.token }), [403, 404], 'Cross-tenant deal');
  }
  console.log('Auth tenant smoke passed: password login, own row matched the tenant claim, both negative controls denied. This checks API behavior, not database RLS enforcement.');
}

try {
  await smoke();
} catch (error) {
  // No response bodies, passwords, or JWTs in CI logs.
  console.error(`Auth tenant smoke failed: ${error.message}`);
  process.exitCode = 1;
}
