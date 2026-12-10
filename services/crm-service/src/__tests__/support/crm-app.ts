/**
 * Builds the CRM app in-process for the enrichment suite: the real
 * `createService` bootstrap (JWT preHandler, central route authorization, body
 * guards), the real enrichment routes, the real Prisma client. No encryption
 * extension and no tenant extension: the engine pins `tenantId` on every query
 * it makes, and field-level encryption is covered by its own suite.
 */

import type { FastifyInstance } from 'fastify';
import {
  createService,
  globalErrorHandler,
  registerHealthRoutes,
  checkDatabase,
} from '@nexus/service-utils';
import { PrismaClient } from '../../../../../node_modules/.prisma/crm-client/index.js';
import { registerEnrichmentRoutes } from '../../routes/enrichment.routes.js';
import { CRM_DB_URL, JWT_SECRET, fakeProducer } from './harness.js';

export interface CrmTestApp {
  app: FastifyInstance;
  prisma: PrismaClient;
  producer: ReturnType<typeof fakeProducer>;
  close: () => Promise<void>;
}

export async function buildCrmApp(): Promise<CrmTestApp> {
  const prisma = new PrismaClient({ datasources: { db: { url: CRM_DB_URL } }, log: ['error'] });

  const app = await createService({
    name: 'crm-service-test',
    port: 0,
    jwtSecret: JWT_SECRET,
    corsOrigins: ['http://localhost:3000'],
  });

  const producer = fakeProducer();
  app.setErrorHandler(globalErrorHandler);
  registerHealthRoutes(app, 'crm-service-test', [() => checkDatabase(prisma as any)]);

  await registerEnrichmentRoutes(app, prisma as any, producer as any);
  await app.ready();

  return {
    app,
    prisma,
    producer,
    close: async () => {
      await app.close();
      await prisma.$disconnect();
    },
  };
}

export async function resetCrmDb(prisma: PrismaClient): Promise<void> {
  await prisma.$executeRawUnsafe(
    'TRUNCATE TABLE "EnrichmentJob", "FieldPermission", "Contact", "Account", "OutboxMessage" RESTART IDENTITY CASCADE'
  );
}
