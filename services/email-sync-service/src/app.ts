import { createService, registerHealthRoutes, checkDatabase, requestTenantScopeHook } from '@nexus/service-utils';
import type { FastifyInstance } from 'fastify';
import { registerRoutes } from './routes/index.js';
import { registerGraphQL } from './graphql/index.js';
import { ServiceDeps } from './routes/types.js';

export interface BuildAppOptions {
  port: number;
  jwtSecret: string;
  corsOrigins: string[];
  deps: ServiceDeps;
  /**
   * The client the health and readiness probes run on: the raw one, never `deps.prisma`.
   *
   * A probe has no tenant - the container runtime calls it before any request, with no
   * token and nothing bound - and the tenant-scoped client refuses every raw operation
   * without a tenant by design. Handing the scoped client to the health route makes the
   * probe answer 503 and the container unhealthy, which is how the first deploy of
   * b5ee794d failed at start on this service.
   */
  healthPrisma: { $queryRaw: (...args: any[]) => Promise<unknown> };
  /** Field encryption for OAuth tokens, when a key is configured. */
  enc?: { encrypt: (v: string) => string };
  /** Register GraphQL too (off in route tests, which need no schema boot). */
  withGraphQL?: boolean;
}

/**
 * Build the HTTP app without listening, so tests can drive it with `app.inject`
 * against the stub providers and an in-memory database.
 */
export async function buildApp(opts: BuildAppOptions): Promise<FastifyInstance> {
  const app = await createService({
    name: 'email-sync-service',
    port: opts.port,
    jwtSecret: opts.jwtSecret,
    corsOrigins: opts.corsOrigins,
    publicPrefixes: ['/oauth/'],
  });

  // Seed the request's tenant for the tenant-scoped client; the shared hook reads the JWT claim
  // and, for internal routes, requestContext. The OAuth callback prefix is public and carries no
  // tenant, so it simply never reaches a bound query.
  app.addHook('preHandler', requestTenantScopeHook());

  registerHealthRoutes(app, 'email-sync-service', [() => checkDatabase(opts.healthPrisma as any)]);
  await registerRoutes(app, opts.deps, opts.enc);
  if (opts.withGraphQL !== false) {
    await registerGraphQL(app, opts.deps.prisma as any);
  }
  return app;
}
