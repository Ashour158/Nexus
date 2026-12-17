import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { createYoga } from 'graphql-yoga';
import { buildSubgraphSchema } from '@apollo/subgraph';
import { parse } from 'graphql';
import { checkPermission, PERMISSIONS } from '@nexus/service-utils';
import { resolvers } from './resolvers.js';
import { buildContext, VERIFIED_TENANT_HEADER } from './context.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const typeDefs = readFileSync(join(__dirname, 'schema.graphql'), 'utf-8');

export function registerGraphQL(fastify: FastifyInstance, prisma: any) {
  const schema = buildSubgraphSchema([{ typeDefs: parse(typeDefs), resolvers: resolvers as any }]);

  const yoga = createYoga({
    schema,
    context: buildContext(prisma),
    logging: false,
    graphqlEndpoint: '/graphql',
    maskedErrors: {
      maskError(error) {
        return error as Error;
      },
    },
  });

  // The body has to survive both parsers. graphql-yoga's node adapter builds its
  // Request from req.raw, and Fastify's JSON content-type parser has already
  // drained that stream into req.body, so a JSON POST to /graphql answered 400
  // "POST body sent invalid JSON" before any resolver ran: every GraphQL mutation
  // in every service was unreachable. This tee copies the chunks onto req.rawBody
  // as they stream past without consuming them, so Fastify's parser still sees the
  // same stream and req.body is unchanged for every other route.
  fastify.addHook('preParsing', (request, _reply, payload, done) => {
    if (!(request.raw.url ?? '').split('?')[0].endsWith('/graphql')) {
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

  fastify.route({
    url: '/graphql',
    method: ['POST', 'GET', 'OPTIONS'],
    handler: async (req, reply) => {
      // The tenant a resolver filters on is the one the server verified, never the
      // one the caller wrote: requestContext.tenantId is filled by the global auth
      // hook after the JWT is verified. Overwrite the header both branches read, so
      // a caller that sends its own cannot choose whose rows it sees.
      const grants = (req as any).user?.permissions ?? [];
      const edit = checkPermission(grants, PERMISSIONS.KNOWLEDGE.MANAGE);
      if (!edit && !checkPermission(grants, PERMISSIONS.KNOWLEDGE.READ)) {
        return reply.code(403).send({ error: 'Knowledge read access required.' });
      }
      req.raw.headers['x-nexus-verified-kb-editor'] = edit ? '1' : '0';
      const verifiedTenant = (req as any).requestContext?.get?.('tenantId') ?? (req as any).user?.tenantId;
      if (typeof verifiedTenant === 'string' && verifiedTenant) {
        (req.raw.headers as Record<string, unknown>)[VERIFIED_TENANT_HEADER] = verifiedTenant;
      } else {
        delete (req.raw.headers as Record<string, unknown>)[VERIFIED_TENANT_HEADER];
      }
      // Hand yoga the body the tee captured. Falls through to the node adapter for
      // GET and for any request that carries no body.
      const rawBody = (req as unknown as { rawBody?: Buffer }).rawBody;
      if (req.method === 'POST' && rawBody && rawBody.length > 0) {
        const headers = new Headers();
        for (const [key, value] of Object.entries(req.headers as Record<string, unknown>)) {
          if (typeof value === 'string') headers.set(key, value);
          else if (Array.isArray(value)) headers.set(key, value.join(', '));
        }
        const url = `${req.protocol}://${req.headers.host ?? 'localhost'}${req.raw.url}`;
        const yogaRequest = new Request(url, { method: req.method, headers, body: new Uint8Array(rawBody) });
        const response = await yoga.handleRequest(yogaRequest, { request: yogaRequest });
        reply.status(response.status);
        response.headers.forEach((value: string, key: string) => {
          void reply.header(key, value);
        });
        return reply.send(response.body);
      }
      const response = await yoga.handleNodeRequestAndResponse(req.raw, reply.raw);
      reply.status(response.status);
      for (const [key, value] of response.headers) {
        void reply.header(key, value);
      }
      return reply.send(response.body);
    },
  });

  fastify.log.info('GraphQL subgraph registered at /graphql');
}
