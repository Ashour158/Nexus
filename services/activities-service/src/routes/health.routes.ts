import type { FastifyInstance } from 'fastify';
import { registerHealthRoutes, checkDatabase } from '@nexus/service-utils';
import type { ActivitiesPrisma } from '../prisma.js';

export function registerActivitiesHealthRoutes(app: FastifyInstance, prisma?: ActivitiesPrisma): void {
  // NEGATIVE CONTROL, scratch branch, never merged. The service is fine in every other
  // respect; its health check is forced to fail so that the PR-time boot check's
  // "never became healthy" assertion is proved to fire on a real image. The detached
  // $queryRaw that this branch used to carry is not reproducible here: this service's
  // factory hands the poller a bound client, so the detached call works and the branch
  // went green.
  void prisma;
  const checks = [
    async () => {
      throw new Error('boot check negative control: /health must not answer 200');
    },
  ];
  registerHealthRoutes(app, 'activities-service', checks);
}
