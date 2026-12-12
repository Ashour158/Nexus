import { PrismaClient } from '../../../node_modules/.prisma/ticket-client/index.js';
import { createPrismaClientWithReplicas } from '@nexus/service-utils/prisma-client';
import { AsyncLocalStorage } from 'node:async_hooks';

export const tenantAls = new AsyncLocalStorage<{ tenantId: string }>();

export type TicketPrisma = PrismaClient & { $read: PrismaClient };
let prisma: TicketPrisma | null = null;
let pinClient: (PrismaClient & { $read: PrismaClient }) | null = null;

export function getPrisma(): TicketPrisma {
  if (!prisma) {
    const base = createPrismaClientWithReplicas(
      (url: string) =>
        new PrismaClient({
          datasources: {
            db: { url },
          },
          log: ['error'],
        }),
      { connectionLimit: 5, poolTimeout: 10, writeUrl: process.env.TICKET_DATABASE_URL }
    );
    pinClient = base;
    // No tenant extension any more. The request path wraps this in
    // createTenantScopedClient; the pin client below is for the two reads that
    // legitimately happen before a tenant is known.
    prisma = base as unknown as TicketPrisma;
  }
  return prisma;
}

/**
 * The client for the two reads that happen before a tenant is known, and for
 * nothing else:
 *
 *   - the SLA sweep's tenant enumeration, which calls the SECURITY DEFINER
 *     function nexus_active_tenants() rather than scanning a table unbound;
 *   - the public CSAT respond path, where the token is the credential and the
 *     survey row names the tenant.
 *
 * Everything else runs on the tenant-scoped client. Named for the job rather than
 * "raw", because a general unscoped accessor is what the tenant gate exists to
 * stop exporting.
 */
export function getPinClient(): PrismaClient & { $read: PrismaClient } {
  if (!pinClient) getPrisma();
  return pinClient!;
}
