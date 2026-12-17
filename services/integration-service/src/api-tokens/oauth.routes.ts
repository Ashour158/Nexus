import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import type { JwtPayload } from '@nexus/shared-types';
import { PERMISSIONS, requirePermission } from '@nexus/service-utils';
import { z } from 'zod';
import type { IntegrationPrisma } from '../prisma.js';
import { authorization, oauthIssuer, registration, tokenRequest } from './oauth.js';

function credentials(header?: string) {
  const encoded = /^Basic ([A-Za-z0-9+/]+=*)$/i.exec(header ?? '');
  if (!encoded) return null;
  const parts = Buffer.from(encoded[1], 'base64').toString('utf8').split(':');
  if (parts.length !== 2 || !z.string().cuid().safeParse(parts[0]).success || !/^[\w-]{43}$/.test(parts[1])) return null;
  return { id: parts[0], secret: parts[1] };
}
function noStore(reply: FastifyReply) {
  reply.header('Cache-Control', 'no-store').header('Pragma', 'no-cache').header('Referrer-Policy', 'no-referrer');
}
function invalidClient(reply: FastifyReply) {
  return reply.code(401).header('WWW-Authenticate', 'Basic realm="Nexus"').send({ error: 'invalid_client' });
}
const actor = (request: FastifyRequest) => (request as unknown as { user: JwtPayload }).user;

export async function registerPublicOAuth(app: FastifyInstance, scoped: IntegrationPrisma, pin: IntegrationPrisma) {
  const issuer = oauthIssuer(scoped, pin);
  const manage = { preHandler: requirePermission(PERMISSIONS.INTEGRATIONS.MANAGE) };

  app.post('/api/v1/integrations/oauth/clients', manage, async (request, reply) => {
    noStore(reply);
    const input = registration.safeParse(request.body);
    if (!input.success) return reply.code(400).send({ error: 'invalid_client_metadata' });
    return reply.code(201).send(await issuer.create(actor(request), input.data));
  });

  app.delete('/api/v1/integrations/oauth/clients/:id', manage, async (request, reply) => {
    const params = z.object({ id: z.string().cuid() }).safeParse(request.params);
    if (!params.success || !await issuer.revoke(actor(request).tenantId, params.data.id)) {
      return reply.code(404).send({ error: 'unknown_client' });
    }
    return reply.code(204).send();
  });

  app.get('/api/v1/integrations/oauth/authorize', manage, async (request, reply) => {
    noStore(reply);
    const input = authorization.strict().safeParse(request.query);
    if (!input.success) return reply.code(400).send({ error: 'invalid_request' });
    const result = await issuer.authorize(actor(request), input.data);
    return reply.code(result.error ? 400 : 200).send(result);
  });

  app.post('/api/v1/integrations/oauth/authorize', manage, async (request, reply) => {
    noStore(reply);
    const input = authorization.extend({ approve: z.boolean() }).strict().safeParse(request.body);
    if (!input.success) return reply.code(400).send({ error: 'invalid_request' });
    const result = await issuer.authorize(actor(request), input.data, input.data.approve);
    if (!result.redirect) return reply.code(400).send({ error: result.error });
    return reply.code(303).header('Location', result.redirect).send();
  });

  // Scope form decoding to the token exchange. Duplicate parameters, client
  // credentials in the body, and wildcard scopes are deliberately unsupported.
  await app.register(async r => {
    r.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string' }, (_req, body, done) => {
      const data: Record<string, string> = Object.create(null);
      for (const [key, value] of new URLSearchParams(String(body))) {
        if (key in data) return done(null, null);
        data[key] = value;
      }
      done(null, data);
    });
    r.post('/api/v1/ext/v1/oauth/token', { bodyLimit: 8192 }, async (request, reply) => {
      noStore(reply);
      const basic = credentials(request.headers.authorization);
      if (!basic) return invalidClient(reply);
      const input = tokenRequest.safeParse(request.body);
      if (!input.success) {
        const grant = (request.body as { grant_type?: unknown } | null)?.grant_type;
        const unsupported = grant && grant !== 'authorization_code' && grant !== 'client_credentials';
        return reply.code(400).send({ error: unsupported ? 'unsupported_grant_type' : 'invalid_request' });
      }
      const result = await issuer.issue(basic.id, basic.secret, input.data);
      if ('error' in result && result.error === 'invalid_client') return invalidClient(reply);
      return reply.code('error' in result ? 400 : 200).send(result);
    });
  });
}
