import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { registerPortalRoutes } from '../routes/portal.routes.js';

async function app() {
  const portal = {
    accept: vi.fn(async () => ({ accepted: true, statusFlipped: true })),
    reject: vi.fn(async () => ({ rejected: true, statusFlipped: true })),
  };
  const server = Fastify();
  await registerPortalRoutes(server, portal as never);
  return { server, portal };
}

describe('portal decision route', () => {
  it('passes the signer attestation to the acceptance', async () => {
    const { server, portal } = await app();
    const res = await server.inject({ method: 'POST', url: '/portal/tok_1/accept', payload: {
      version: 2, signerName: '  Mona Adel ', signerTitle: 'Procurement Lead', signedAt: '2026-12-21T10:00:00.000Z',
    } });
    expect(res.statusCode).toBe(200);
    expect(portal.accept).toHaveBeenCalledWith('tok_1', expect.anything(), 2, {
      signerName: 'Mona Adel', signerTitle: 'Procurement Lead', clientSignedAt: '2026-12-21T10:00:00.000Z',
    });
  });

  it('accepts a decision without attestation', async () => {
    const { server, portal } = await app();
    expect((await server.inject({ method: 'POST', url: '/portal/tok_1/accept', payload: { version: 2 } })).statusCode).toBe(200);
    expect(portal.accept).toHaveBeenCalledWith('tok_1', expect.anything(), 2, {});
  });

  it('refuses a malformed signing time rather than dropping it', async () => {
    const { server, portal } = await app();
    const res = await server.inject({ method: 'POST', url: '/portal/tok_1/accept', payload: { version: 2, signedAt: 'yesterday' } });
    expect(res.statusCode).toBeGreaterThanOrEqual(400);
    expect(portal.accept).not.toHaveBeenCalled();
  });

  it('passes the rejection reason through', async () => {
    const { server, portal } = await app();
    await server.inject({ method: 'POST', url: '/portal/tok_1/reject', payload: { version: 2, reason: 'Too expensive' } });
    expect(portal.reject).toHaveBeenCalledWith('tok_1', 'Too expensive', expect.anything(), 2);
  });
});
