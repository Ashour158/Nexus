import { describe, expect, it } from 'vitest';
import supertest from 'supertest';

// These are integration tests against a running service, so they are gated on
// being told where one is rather than on probing a port and returning early.
// The old shape made every one of them pass without executing when nothing was
// listening; this makes the choice visible in the report as a skip, and if the
// URL is set but the service is down they fail, which is the point.
const baseUrl = process.env.COMM_SERVICE_TEST_URL;
const token = process.env.TEST_JWT_TOKEN ?? '';


const describeIfService = baseUrl ? describe : describe.skip;

describeIfService('comm-service integration', () => {
  // The suite only runs when a URL was given, so it is a string here.
  const request = supertest(baseUrl as string);

  it('GET /health returns 200', async () => {
    const r = await request.get('/health');
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ status: 'healthy', service: 'comm-service' });
  });

  it('Unauthenticated request returns 401', async () => {
    const r = await request.get('/api/v1/templates');
    expect(r.status).toBe(401);
  });

  it('GET /api/v1/templates with auth returns list', async () => {
    expect(token, 'TEST_JWT_TOKEN is required for live suites').toBeTruthy();
    const r = await request.get('/api/v1/templates').set('Authorization', `Bearer ${token}`);
    expect(r.status).toBe(200);
    expect(r.body.success).toBe(true);
    if (r.status === 200) expect(Array.isArray(r.body.data ?? r.body)).toBe(true);
  });

  it('POST /api/v1/templates with invalid body returns 400/422', async () => {
    expect(token, 'TEST_JWT_TOKEN is required for live suites').toBeTruthy();
    const r = await request
      .post('/api/v1/templates')
      .set('Authorization', `Bearer ${token}`)
      .send({ name: '' });
    expect([400, 422]).toContain(r.status);
    expect(r.body.success === false || Boolean(r.body.error)).toBe(true);
  });

  it('POST /api/v1/templates with valid body creates template', async () => {
    expect(token, 'TEST_JWT_TOKEN is required for live suites').toBeTruthy();
    const r = await request
      .post('/api/v1/templates')
      .set('Authorization', `Bearer ${token}`)
      .send({
        name: 'Test Template',
        subject: 'Hello {{firstName}}',
        body: '<p>Hi {{firstName}},</p>',
        type: 'EMAIL',
      });
    expect(r.status).toBe(201);
    expect(r.body.data.id).toEqual(expect.any(String));
  });

  it('GET /api/v1/sequences with auth returns list', async () => {
    expect(token, 'TEST_JWT_TOKEN is required for live suites').toBeTruthy();
    const r = await request.get('/api/v1/sequences').set('Authorization', `Bearer ${token}`);
    expect(r.status).toBe(200);
    expect(r.body.success).toBe(true);
  });
});
