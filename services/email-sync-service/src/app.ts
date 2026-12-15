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

  registerHealthRoutes(app, 'email-sync-service', [() => checkDatabase(opts.deps.prisma as any)]);
  await registerRoutes(app, opts.deps, opts.enc);
  if (opts.withGraphQL !== false) {
    await registerGraphQL(app, opts.deps.prisma as any);
  }
  return app;
}
