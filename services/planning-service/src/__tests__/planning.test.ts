import { describe, expect, it } from 'vitest';
import supertest from 'supertest';

// These are integration tests against a running service, so they are gated on
// being told where one is rather than on probing a port and returning early.
// The old shape made every one of them pass without executing when nothing was
// listening; this makes the choice visible in the report as a skip, and if the
// URL is set but the service is down they fail, which is the point.
const baseUrl = process.env.PLANNING_SERVICE_TEST_URL;
const token = process.env.TEST_JWT_TOKEN ?? '';


const describeIfService = baseUrl ? describe : describe.skip;

describeIfService('planning-service integration', () => {
  // The suite only runs when a URL was given, so it is a string here.
  const request = supertest(baseUrl as string);

  it('GET /health returns 200', async () => {
    const r = await request.get('/health');
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ status: 'healthy', service: 'planning-service' });
  });

  it('GET /api/v1/quotas without auth returns 401', async () => {
    const r = await request.get('/api/v1/quotas');
    expect(r.status).toBe(401);
  });

  it('GET /api/v1/quotas with auth returns data', async () => {
    expect(token, 'TEST_JWT_TOKEN is required for live suites').toBeTruthy();
    const r = await request.get('/api/v1/quotas').set('Authorization', `Bearer ${token}`);
    expect(r.status).toBe(200);
    expect(r.body.success).toBe(true);
  });

  it('GET /api/v1/forecasts with auth returns data', async () => {
    expect(token, 'TEST_JWT_TOKEN is required for live suites').toBeTruthy();
    const r = await request.get('/api/v1/forecasts').set('Authorization', `Bearer ${token}`);
    expect(r.status).toBe(200);
    expect(r.body.success).toBe(true);
  });

  it('POST /api/v1/quotas with invalid body returns 400/422', async () => {
    expect(token, 'TEST_JWT_TOKEN is required for live suites').toBeTruthy();
    const r = await request
      .post('/api/v1/quotas')
      .set('Authorization', `Bearer ${token}`)
      .send({});
    expect([400, 422]).toContain(r.status);
    expect(r.body.success === false || Boolean(r.body.error)).toBe(true);
  });
});
