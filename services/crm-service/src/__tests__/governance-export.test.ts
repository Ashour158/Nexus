import Fastify from 'fastify';
import { it, expect, vi } from 'vitest';
import { registerGovernanceRoutes } from '../routes/internal-governance.routes.js';

it('requires the internal token and tenant agreement before filtering decrypted profiles', async () => {
  const app = Fastify();
  const item = { id: 'subject', email: 'Subject@example.test', firstName: 'A', lastName: 'B', phone: null };
  const contact = vi.fn(async () => [item, { ...item, email: 'other@example.test' }]);
  const lead = vi.fn(async () => []);
  vi.stubEnv('INTERNAL_SERVICE_TOKEN', 'scope-test-governance-token');
  try {
    await registerGovernanceRoutes(app, { contact: { findMany: contact }, lead: { findMany: lead } } as never);
    const visit = (tenant: string, token: string) => app.inject({
      method: 'POST', url: '/api/v1/internal/governance/job',
      headers: { 'x-service-token': token, 'x-tenant-id': tenant },
      payload: { jobId: 'job', tenantId: 'A', requestedBy: 'admin', input: { kind: 'EXPORT', subjectEmail: 'subject@example.test' } },
    });
    expect((await visit('A', 'bad')).statusCode).toBe(401);
    expect((await visit('B', 'scope-test-governance-token')).statusCode).toBe(400);
    expect(contact).not.toHaveBeenCalled();
    const response = await visit('A', 'scope-test-governance-token');
    expect(response.statusCode).toBe(200);
    expect(response.json().data.snapshot.contacts).toEqual([item]);
    expect(contact).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ tenantId: 'A' }) }));
    expect(lead).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ tenantId: 'A' }) }));
  } finally {
    vi.unstubAllEnvs();
    await app.close();
  }
});
