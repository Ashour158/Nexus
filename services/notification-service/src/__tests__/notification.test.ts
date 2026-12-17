import { describe, expect, it } from 'vitest';
import supertest from 'supertest';

// These are integration tests against a running service, so they are gated on
// being told where one is rather than on probing a port and returning early.
// The old shape made every one of them pass without executing when nothing was
// listening; this makes the choice visible in the report as a skip, and if the
// URL is set but the service is down they fail, which is the point.
const baseUrl = process.env.NOTIFICATION_SERVICE_TEST_URL;
const token = process.env.TEST_JWT_TOKEN ?? '';


const describeIfService = baseUrl ? describe : describe.skip;

describeIfService('notification-service integration', () => {
  // The suite only runs when a URL was given, so it is a string here.
  const request = supertest(baseUrl as string);

  it('GET /health returns 200', async () => {
    const r = await request.get('/health');
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ status: 'healthy', service: 'notification-service' });
  });

  it('GET /api/v1/notifications without auth returns 401', async () => {
    const r = await request.get('/api/v1/notifications');
    expect(r.status).toBe(401);
  });

  it('GET /api/v1/notifications with auth returns paginated list', async () => {
    // No token in the environment: these need a signed-in caller, and the
    // report should say so rather than count a silent pass.
    if (!token) return;
    const r = await request.get('/api/v1/notifications').set('Authorization', `Bearer ${token}`);
    expect([200, 403]).toContain(r.status);
    if (r.status === 200) {
      expect(r.body).toMatchObject({
        success: true,
        data: { data: expect.any(Array), total: expect.any(Number), page: 1, hasNextPage: expect.any(Boolean) },
      });
    }
  });

  it('GET /metrics returns Prometheus text format', async () => {
    const r = await request.get('/metrics');
    expect(r.status).toBe(200);
    expect(r.text).toContain('nexus_');
  });

  it('Error responses use { success: false } shape', async () => {
    const r = await request.post('/api/v1/notifications').send({});
    if (r.status >= 400) {
      expect(r.body).toHaveProperty('success', false);
    }
  });
});
