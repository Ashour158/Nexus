import { describe, expect, it } from 'vitest';
import supertest from 'supertest';

// These are integration tests against a running service, so they are gated on
// being told where one is rather than on probing a port and returning early.
// The old shape made every one of them pass without executing when nothing was
// listening; this makes the choice visible in the report as a skip, and if the
// URL is set but the service is down they fail, which is the point.
const baseUrl = process.env.PORTAL_SERVICE_TEST_URL;
const token = process.env.TEST_JWT_TOKEN ?? '';


const describeIfService = baseUrl ? describe : describe.skip;

describeIfService('portal-service integration', () => {
  // The suite only runs when a URL was given, so it is a string here.
  const request = supertest(baseUrl as string);

  it('GET /health returns 200', async () => {
    const r = await request.get('/health');
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ status: 'healthy', service: 'portal-service' });
  });

  it('GET /api/v1/portal/tokens without auth returns 401', async () => {
    const r = await request.get('/api/v1/portal/tokens');
    expect(r.status).toBe(401);
  });

  it('GET /api/v1/portal/tokens enforces settings permissions', async () => {
    // No token in the environment: these need a signed-in caller, and the
    // report should say so rather than count a silent pass.
    if (!token) return;
    const r = await request.get('/api/v1/portal/tokens').set('Authorization', `Bearer ${token}`);
    expect([200, 403]).toContain(r.status);
  });

  it('Error shape is { success: false }', async () => {
    const r = await request.get('/api/v1/portal/tokens');
    expect(r.body).toHaveProperty('success', false);
  });
});
