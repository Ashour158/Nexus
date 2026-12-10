import { readFileSync } from 'node:fs';
import type { FastifyInstance } from 'fastify';
import { createYoga } from 'graphql-yoga';
import { buildSubgraphSchema } from '@apollo/subgraph';
import { GraphQLError, parse } from 'graphql';
import { checkPermission } from './rbac.js';

/**
 * Minimal shape a GraphQL context must expose for the auth guards below. Both the
 * verified `userId` and the resolved `permissions` come from a cryptographically
 * verified JWT (see `verifyBearerToken`); an unauthenticated request has a null
 * `userId` and empty `permissions`.
 */
export interface AuthGraphQLContext {
  userId: string | null;
  permissions?: string[];
  roles?: string[];
}

/**
 * Throw a GraphQL `UNAUTHENTICATED` error unless the context carries a verified
 * user. Use as the minimum gate on read queries.
 */
export function requireGqlAuth(ctx: AuthGraphQLContext): void {
  if (!ctx.userId) {
    throw new GraphQLError('Not authenticated', {
      extensions: { code: 'UNAUTHENTICATED', status: 401 },
    });
  }
}

/**
 * Throw a GraphQL auth error unless the verified user holds `permission`.
 * Reuses the REST permission catalog via {@link checkPermission}, so GraphQL and
 * REST enforce identical permission strings and scope semantics.
 */
export function requireGqlPermission(ctx: AuthGraphQLContext, permission: string): void {
  requireGqlAuth(ctx);
  if (!checkPermission(ctx.permissions ?? [], permission)) {
    throw new GraphQLError(`Permission required: ${permission}`, {
      extensions: { code: 'FORBIDDEN', status: 403, permission },
    });
  }
}

export interface GraphQLSubgraphConfig {
  schemaPath: string;
  resolvers: Record<string, unknown>;
  contextFactory?: (ctx: { req: any; reply: any }) => Promise<Record<string, unknown>> | Record<string, unknown>;
}

export async function registerGraphQLSubgraph(
  fastify: FastifyInstance,
  config: GraphQLSubgraphConfig
) {
  const typeDefs = readFileSync(config.schemaPath, 'utf-8');
  const schema = buildSubgraphSchema([{ typeDefs: parse(typeDefs), resolvers: config.resolvers as any }]);

  const yoga = createYoga({
    schema,
    context: config.contextFactory,
    logging: false,
    graphqlEndpoint: '/graphql',
    maskedErrors: { maskError(error) { return error as Error; } },
  });

  installGraphQLBodyCapture(fastify);

  fastify.route({
    url: '/graphql',
    method: ['POST', 'GET', 'OPTIONS'],
    handler: async (req, reply) => {
      return handleGraphQLRequest(yoga as any, req, reply);
    },
  });

  fastify.log.info('GraphQL subgraph registered at /graphql');
}

/**
 * GraphQL over Fastify: the body has to survive both parsers.
 *
 * graphql-yoga's node adapter builds its Request from the raw Node stream
 * (`req.raw`). Fastify's JSON content-type parser has already read that stream to
 * produce `req.body`, so by the time yoga reads it there is nothing left: a JSON
 * POST to /graphql answered 400 "POST body sent invalid JSON" and no resolver ran.
 *
 * `installGraphQLBodyCapture` adds a preParsing hook that copies the incoming
 * chunks onto `req.rawBody` as they stream past, without consuming them: Fastify's
 * parser still receives the same stream and still produces `req.body` for every
 * other route. `handleGraphQLRequest` hands yoga a Request built from that buffer
 * instead of from the drained stream.
 *
 * NO SERVICE CALLS THESE YET. Each of the 27 services carries its own copy of the
 * /graphql registration and its own copy of this tee, applied there rather than
 * swept onto this helper, because retiring 27 copies is a separate change from
 * fixing a dead mutation path. This is the version the first service to move will
 * get, and it carries its own test so the move is safe.
 */
export function installGraphQLBodyCapture(fastify: FastifyInstance): void {
  fastify.addHook('preParsing', (request, _reply, payload, done) => {
    const path = (request.raw.url ?? '').split('?')[0];
    if (!path.endsWith('/graphql')) {
      done(null, payload);
      return;
    }
    const chunks: Buffer[] = [];
    payload.on('data', (chunk: Buffer) => {
      chunks.push(Buffer.from(chunk));
    });
    payload.on('end', () => {
      (request as unknown as { rawBody?: Buffer }).rawBody = Buffer.concat(chunks);
    });
    payload.on('error', (err: Error) => done(err));
    done(null, payload);
  });
}

/** Answer one /graphql request from the body the tee captured. */
export async function handleGraphQLRequest(
  yoga: {
    handleRequest: (request: Request, ctx?: unknown) => Promise<Response>;
    handleNodeRequestAndResponse: (req: any, reply: any, ctx?: unknown) => Promise<Response>;
  },
  req: any,
  reply: any
): Promise<unknown> {
  const rawBody = (req as unknown as { rawBody?: Buffer }).rawBody;
  if (req.method !== 'POST' || !rawBody || rawBody.length === 0) {
    // No initial context on this path, the same way each service's own GET
    // fallback calls it: yoga's node adapter builds the Request itself and puts
    // it in the context, and no service's buildContext reads req or reply.
    const response = await yoga.handleNodeRequestAndResponse(req.raw, reply.raw);
    reply.status(response.status);
    response.headers.forEach((value: string, key: string) => {
      void reply.header(key, value);
    });
    return reply.send(response.body);
  }
  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers as Record<string, unknown>)) {
    if (typeof value === 'string') headers.set(key, value);
    else if (Array.isArray(value)) headers.set(key, value.join(', '));
  }
  const url = `${req.protocol}://${req.headers.host ?? 'localhost'}${req.raw.url}`;
  const request = new Request(url, { method: req.method, headers, body: new Uint8Array(rawBody) });
  const response = await yoga.handleRequest(request, { request });
  reply.status(response.status);
  response.headers.forEach((value: string, key: string) => {
    void reply.header(key, value);
  });
  return reply.send(response.body);
}
