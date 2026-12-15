import { createService, enterTenantScope, registerHealthRoutes, checkDatabase } from '@nexus/service-utils';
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

  // Seed the request's tenant for the tenant-scoped client. The service's OAuth callback path is
  // public and has no tenant to bind, which is why the client is scoped per query rather than the
  // whole process: a public request simply never reaches a bound query.
  app.addHook('preHandler', async (request) => {
    const user = (request as any).user as { tenantId?: string; sub?: string } | undefined;
    const tenantId = user?.tenantId ?? ((request as any).requestContext?.get('tenantId') as string | undefined);
    if (tenantId) enterTenantScope({ tenantId, userId: user?.sub });
  });

  registerHealthRoutes(app, 'email-sync-service', [() => checkDatabase(opts.deps.prisma as any)]);
  await registerRoutes(app, opts.deps, opts.enc);
  if (opts.withGraphQL !== false) {
    await registerGraphQL(app, opts.deps.prisma as any);
  }
  return app;
}
