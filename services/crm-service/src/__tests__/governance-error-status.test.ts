/**
 * The governance refusals reach the client as 503, not as an unexplained 500.
 *
 * WHAT IS PROVEN
 *   1. A sharing fault on the LIST path (filterReadableRecords) surfaces the
 *      controlled SharingCheckUnavailableError, not a raw prisma failure.
 *   2. That error, and the GovernanceUnavailableError the write guards throw,
 *      both come out of the real globalErrorHandler as 503 with code
 *      GOVERNANCE_UNAVAILABLE.
 *
 * WHY IT NEEDED ITS OWN TEST: the handler builds its structured envelope only for
 * NexusError, and for anything else it honours a statusCode only in the 4xx
 * range. Both classes declared 503 while extending Error, so every refusal was
 * rendered as 500 INTERNAL_ERROR - the posture was enforced in the code and read
 * as a server crash over HTTP.
 */

import Fastify from 'fastify';
import { beforeAll, describe, expect, it } from 'vitest';
import { globalErrorHandler } from '@nexus/service-utils';

process.env.LOG_LEVEL = process.env.LOG_LEVEL ?? 'silent';

describe('governance refusals over HTTP', () => {
  let app: ReturnType<typeof Fastify>;

  beforeAll(async () => {
    const { GovernanceUnavailableError } = await import('../lib/governance-mode.js');
    const { filterReadableRecords } = await import('../lib/sharing.js');

    app = Fastify();
    app.setErrorHandler(globalErrorHandler);

    app.get('/governance', async () => {
      throw new GovernanceUnavailableError('field-permissions');
    });

    // The list path exactly as the routes call it: the context load throws.
    app.get('/list', async () => {
      const prisma = {
        orgWideDefault: {
          findFirst: async () => {
            throw new Error('connection terminated unexpectedly');
          },
        },
        sharingRule: { findMany: async () => [] },
        manualShare: { findMany: async () => [] },
      } as any;
      const jwt = { sub: 'caller-1', tenantId: 'tenant-1', permissions: ['*'] } as any;
      return filterReadableRecords(prisma, 'tenant-1', jwt, 'account', [{ id: 'rec-1', ownerId: 'caller-1' }]);
    });

    await app.ready();
  });

  it('returns 503 with a governance code when a guard refuses', async () => {
    const res = await app.inject({ method: 'GET', url: '/governance' });
    expect(res.statusCode, 'the 503 declared by the guard did not reach the client').toBe(503);
    expect(JSON.parse(res.payload).error.code).toBe('GOVERNANCE_UNAVAILABLE');
  });

  it('returns 503, not 500, when the list path cannot evaluate sharing', async () => {
    const res = await app.inject({ method: 'GET', url: '/list' });
    expect(res.statusCode, 'a sharing fault on the list path is an unexplained server error').toBe(503);
    expect(JSON.parse(res.payload).error.code).toBe('GOVERNANCE_UNAVAILABLE');
  });
});
