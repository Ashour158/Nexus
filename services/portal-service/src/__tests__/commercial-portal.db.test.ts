import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { PrismaClient } from '../../../../node_modules/.prisma/portal-client/index.js';
import { createPortalService, IllegalPortalTransitionError, PortalQuoteChangedError } from '../services/portal.service.js';

const url = process.env.COMMERCIAL_TEST_PORTAL_URL;

describe.skipIf(!url)('Portal decision history on disposable PostgreSQL', () => {
  it('records a pending receipt, prevents reversal and confirms once on retry', async () => {
    const db = new URL(url!);
    if (!/^postgres(ql)?:$/.test(db.protocol) || !['127.0.0.1', 'localhost'].includes(db.hostname) ||
        !/^\/(qa_|codex_|test_)/.test(db.pathname)) throw new Error('Expected loopback test database');
    const prisma = new PrismaClient({ datasources: { db: { url: url! } } });
    const tenantId = randomUUID();
    const quote = { id: 'q1', version: 3, status: 'VIEWED', currency: 'EGP', total: 440000, subtotal: 440000,
      lineItems: [{ name: 'Renewal', quantity: 1, unitPrice: 440000 }] };
    let online = false;
    vi.stubGlobal('fetch', vi.fn(async (_url, init) => {
      if (init.method !== 'POST') return Response.json({ success: true, data: quote });
      if (!online) return new Response(null, { status: 503 });
      quote.version++;
      quote.status = JSON.parse(init.body).decision === 'accept' ? 'ACCEPTED' : 'REJECTED';
      return Response.json({ success: true, data: { status: quote.status } });
    }));
    try {
      const service = createPortalService(prisma, prisma);
      const { token } = await service.createToken(tenantId, 'QUOTE', 'q1', 'tester', 1);
      const expired = await service.createToken(tenantId, 'QUOTE', 'q1', 'tester', -1);
      expect(await service.accept(expired.token)).toBeNull();
      await expect(service.accept(token, {}, 2)).rejects.toBeInstanceOf(PortalQuoteChangedError);
      expect(await service.accept(token, {}, 3)).toEqual({ accepted: false, statusFlipped: false });
      expect(await service.priorDecision(token)).toBe('accepted');
      await expect(service.reject(token)).rejects.toBeInstanceOf(IllegalPortalTransitionError);
      online = true;
      expect(await service.accept(token, {}, 3)).toEqual({ accepted: true, statusFlipped: true });
      expect(await service.accept(token)).toEqual({ accepted: true, statusFlipped: true });
      expect(await prisma.portalAuditLog.count({ where: { tenantId, action: 'accepted' } })).toBe(1);
      expect(await prisma.portalAuditLog.count({ where: { tenantId, action: 'pending_accepted' } })).toBe(1);
    } finally {
      vi.unstubAllGlobals();
      await prisma.portalAuditLog.deleteMany({ where: { tenantId } });
      await prisma.portalToken.deleteMany({ where: { tenantId } });
      await prisma.$disconnect();
    }
  }, 15000);
});
