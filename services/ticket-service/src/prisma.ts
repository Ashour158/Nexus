import { getTenantId as getSharedTenantId } from '@nexus/service-utils/request-context';
import { PrismaClient } from '../../../node_modules/.prisma/ticket-client/index.js';
import { createPrismaClientWithReplicas } from '@nexus/service-utils/prisma-client';
import { createTenantPrismaExtension } from '@nexus/service-utils/prisma-tenant';
import { AsyncLocalStorage } from 'node:async_hooks';

export const tenantAls = new AsyncLocalStorage<{ tenantId: string }>();

export type TicketPrisma = PrismaClient & { $read: PrismaClient };
let prisma: TicketPrisma | null = null;
let rawPrisma: (PrismaClient & { $read: PrismaClient }) | null = null;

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
    rawPrisma = base;
    prisma = base.$extends(
      createTenantPrismaExtension(base as any, {
        getTenantId: () => tenantAls.getStore()?.tenantId ?? getSharedTenantId(),
        // Global / cross-tenant tables the SLA poller scans without a tenant ctx.
        skipModels: new Set(['OutboxMessage']),
      })
    ) as unknown as TicketPrisma;
  }
  return prisma;
}

/**
 * The RAW (non-tenant-extended) client. Background sweeps like the SLA breach
 * poller run with NO tenant in AsyncLocalStorage; using the extended client
 * there would fail-closed (TenantContextError). The poller instead reads/writes
 * on this client and pins every query with an explicit `tenantId` from the row.
 */
export function getRawPrisma(): PrismaClient & { $read: PrismaClient } {
  if (!rawPrisma) getPrisma();
  return rawPrisma!;
}

let sweepPrisma: TicketPrisma | null = null;

/**
 * The client the SLA breach sweep runs on. This is a different identity from the
 * application role: its grants are in prisma/migrations/20261210130000_sla_sweep_role,
 * it can read every tenant's Ticket and write only a breach flag, a breach event and
 * two outbox topics. The application role cannot do any of that.
 *
 * Returns null when TICKET_SLA_SWEEP_DATABASE_URL is not set, and the caller must
 * refuse to start the sweep rather than fall back to the application client. A sweep
 * that falls back finds nothing, flags nothing and logs nothing: it looks like a quiet
 * week with no breaches, which is the failure this whole path exists to remove.
 */
export function getSweepPrisma(): TicketPrisma | null {
  const url = process.env.TICKET_SLA_SWEEP_DATABASE_URL;
  if (!url) return null;
  if (!sweepPrisma) {
    // Built the same way as the application client so it carries the same shape,
    // including $read. A smaller pool: the sweep is one sequential scan a minute.
    sweepPrisma = createPrismaClientWithReplicas(
      (u: string) => new PrismaClient({ datasources: { db: { url: u } }, log: ['error'] }),
      { connectionLimit: 2, poolTimeout: 10, writeUrl: url }
    ) as unknown as TicketPrisma;
  }
  return sweepPrisma;
}
