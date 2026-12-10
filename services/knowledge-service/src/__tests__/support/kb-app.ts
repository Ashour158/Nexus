/**
 * Builds the knowledge-service app in-process, exactly as src/index.ts does,
 * minus `listen()` and the GraphQL layer. Shared by the depth suite and by the
 * cross-service article-link test (which runs this on a real port so
 * ticket-service can hydrate article titles over HTTP).
 */

import type { FastifyInstance } from 'fastify';
import {
  createService,
  globalErrorHandler,
  registerHealthRoutes,
  checkDatabase,
} from '@nexus/service-utils';
import { PrismaClient } from '../../../../../node_modules/.prisma/knowledge-client/index.js';
import { createKnowledgeService } from '../../services/knowledge.service.js';
import { registerRoutes } from '../../routes/index.js';
import { JWT_SECRET, KB_DB_URL, fakeProducer } from './harness.js';

export interface KnowledgeTestApp {
  app: FastifyInstance;
  prisma: PrismaClient;
  producer: ReturnType<typeof fakeProducer>;
  close: () => Promise<void>;
}

export async function buildKnowledgeApp(): Promise<KnowledgeTestApp> {
  const prisma = new PrismaClient({ datasources: { db: { url: KB_DB_URL } }, log: ['error'] });

  const app = await createService({
    name: 'knowledge-service-test',
    port: 0,
    jwtSecret: JWT_SECRET,
    corsOrigins: ['http://localhost:3000'],
  });

  const producer = fakeProducer();
  const knowledge = createKnowledgeService(prisma as any, producer as any);

  app.setErrorHandler(globalErrorHandler);
  registerHealthRoutes(app, 'knowledge-service-test', [() => checkDatabase(prisma as any)]);

  await registerRoutes(app, knowledge, prisma as any);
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

/** Empty every table the suite touches, children first. */
export async function resetKbDb(prisma: PrismaClient): Promise<void> {
  await prisma.$executeRawUnsafe(
    'TRUNCATE TABLE "KbView", "KbArticle", "KbCategory", "OutboxMessage" RESTART IDENTITY CASCADE'
  );
}
