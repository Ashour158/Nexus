import { describe, expect, it } from 'vitest';
import supertest from 'supertest';

// These are integration tests against a running service, so they are gated on
// being told where one is rather than on probing a port and returning early.
// The old shape made every one of them pass without executing when nothing was
// listening; this makes the choice visible in the report as a skip, and if the
// URL is set but the service is down they fail, which is the point.
const baseUrl = process.env.TERRITORY_SERVICE_TEST_URL;
const token = process.env.TEST_JWT_TOKEN ?? '';


const describeIfService = baseUrl ? describe : describe.skip;

describeIfService('territory-service integration', () => {
  // The suite only runs when a URL was given, so it is a string here.
  const request = supertest(baseUrl as string);

  it('GET /health returns 200', async () => {
    const r = await request.get('/health');
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ status: 'healthy', service: 'territory-service' });
  });

  it('GET /api/v1/territories without auth returns 401', async () => {
    const r = await request.get('/api/v1/territories');
    expect(r.status).toBe(401);
  });

  it('GET /api/v1/territories with auth returns array', async () => {
    expect(token, 'TEST_JWT_TOKEN is required for live suites').toBeTruthy();
    const r = await request.get('/api/v1/territories').set('Authorization', `Bearer ${token}`);
    expect(r.status).toBe(200);
    expect(r.body.success).toBe(true);
    if (r.status === 200) expect(Array.isArray(r.body.data ?? r.body)).toBe(true);
  });

  it('POST /api/v1/territories with valid body creates territory', async () => {
    expect(token, 'TEST_JWT_TOKEN is required for live suites').toBeTruthy();
    const r = await request
      .post('/api/v1/territories')
      .set('Authorization', `Bearer ${token}`)
      .send({
        name: 'Test Territory', type: 'GEOGRAPHIC',
        rules: [{ field: 'country', operator: 'eq', value: 'US' }],
      });
    expect(r.status).toBe(201);
    expect(r.body.data.id).toEqual(expect.any(String));
  });

  it('POST /api/v1/territories/test-assignment routes a lead', async () => {
    expect(token, 'TEST_JWT_TOKEN is required for live suites').toBeTruthy();
    const r = await request
      .post('/api/v1/territories/test-assignment')
      .set('Authorization', `Bearer ${token}`)
      .send({ leadId: 'test-lead-id', country: 'US', region: 'West' });
    expect(r.status).toBe(200);
    expect(r.body.success).toBe(true);
  });

});
