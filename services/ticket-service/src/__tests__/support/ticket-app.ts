/**
 * Builds the ticket-service app in-process, exactly as src/index.ts does, minus
 * the listen() and the background pollers. Shared by the service-depth suites.
 */

import type { FastifyInstance } from 'fastify';
import {
  createService,
  globalErrorHandler,
  registerHealthRoutes,
  checkDatabase,
} from '@nexus/service-utils';
import { PrismaClient } from '../../../../../node_modules/.prisma/ticket-client/index.js';
import { createTicketsService } from '../../services/tickets.service.js';
import { createCsatService } from '../../services/csat.service.js';
import { createQueuesService } from '../../services/queues.service.js';
import { createArticleLinksService } from '../../services/article-links.service.js';
import { registerSlaRoutes } from '../../routes/sla.routes.js';
import { registerTicketRoutes } from '../../routes/tickets.routes.js';
import { registerCsatRoutes } from '../../routes/csat.routes.js';
import { registerQueueRoutes } from '../../routes/queues.routes.js';
import { registerArticleLinkRoutes } from '../../routes/article-links.routes.js';
import { JWT_SECRET, TICKET_DB_URL, fakeProducer } from './harness.js';

export interface TicketTestApp {
  app: FastifyInstance;
  prisma: PrismaClient;
  producer: ReturnType<typeof fakeProducer>;
  close: () => Promise<void>;
}

export async function buildTicketApp(): Promise<TicketTestApp> {
  const prisma = new PrismaClient({ datasources: { db: { url: TICKET_DB_URL } }, log: ['error'] });

  const app = await createService({
    name: 'ticket-service-test',
    port: 0,
    jwtSecret: JWT_SECRET,
    corsOrigins: ['http://localhost:3000'],
  });

  const producer = fakeProducer();
  // Same wiring as src/index.ts. The tenant-extended client is production's
  // path; here we pass the plain client because every service method pins
  // `tenantId` explicitly and the isolation boundary itself is covered by the
  // RLS suite (packages/security/src/__tests__/rls.test.ts).
  const tickets = createTicketsService(prisma as any, producer as any, prisma as any);

  app.setErrorHandler(globalErrorHandler);
  registerHealthRoutes(app, 'ticket-service-test', [() => checkDatabase(prisma as any)]);

  await registerTicketRoutes(app, tickets);
  await registerSlaRoutes(app, tickets);
  await registerCsatRoutes(app, tickets, createCsatService(prisma as any, prisma as any));
  await registerQueueRoutes(app, createQueuesService(prisma as any));
  await registerArticleLinkRoutes(app, createArticleLinksService(prisma as any));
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

/** Empty every table the suites touch. Order matters: children before parents. */
export async function resetTicketDb(prisma: PrismaClient): Promise<void> {
  await prisma.$executeRawUnsafe(
    'TRUNCATE TABLE "CsatSurvey", "TicketArticle", "TicketEvent", "TicketComment", "Ticket", "RoutingRule", "SupportQueue", "SlaPolicy", "Entitlement", "TicketCounter", "OutboxMessage" RESTART IDENTITY CASCADE'
  );
}
