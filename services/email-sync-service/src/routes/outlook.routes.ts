import { createHash, randomBytes } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { graph, microsoftConfig, microsoftTokens, scope } from '../providers/outlook.provider.js';
import { fail, selfOnly, tenantOf, type ServiceDeps } from './types.js';

function digest(value: string) {
  return createHash('sha256').update(value).digest('base64url');
}

// Both legs require the same authenticated CRM identity. The web callback
// forwards the verifier from its short-lived HttpOnly cookie, never from a URL.
export function registerOutlookRoutes(app: FastifyInstance, deps: ServiceDeps, enc?: { encrypt: (v: string) => string }) {
  app.post('/connection/outlook/init', async (req, reply) => {
    const userId = selfOnly(req, reply);
    if (!userId) return reply;
    const tenantId = tenantOf(req);
    const config = microsoftConfig();
    if (!config) return fail(reply, 503, 'NOT_CONFIGURED', 'Microsoft OAuth is not configured.');
    const verifier = randomBytes(32).toString('base64url');
    const params = new URLSearchParams({
      client_id: config.client_id, redirect_uri: config.redirect_uri, scope,
      response_type: 'code', response_mode: 'query', code_challenge_method: 'S256',
      code_challenge: digest(verifier), state: digest(JSON.stringify([tenantId, userId, verifier])),
    });
    return reply.header('cache-control', 'no-store').send({ url: config.authority + 'authorize?' + params, verifier });
  });

  app.post('/connection/outlook/callback', async (req, reply) => {
    const userId = selfOnly(req, reply);
    if (!userId) return reply;
    const tenantId = tenantOf(req);
    const { code, state, verifier } = (req.body ?? {}) as Record<string, string>;
    if (!code || typeof code !== 'string' || !verifier || typeof verifier !== 'string' ||
        state !== digest(JSON.stringify([tenantId, userId, verifier]))) {
      return fail(reply, 400, 'INVALID_STATE', 'Outlook authorization expired.');
    }
    if (!microsoftConfig()) return fail(reply, 503, 'NOT_CONFIGURED', 'Microsoft OAuth is not configured.');
    try {
      const tokens = await microsoftTokens({ code, code_verifier: verifier });
      const response = await fetch(graph + '?$select=mail,userPrincipalName', {
        headers: { authorization: 'Bearer ' + tokens.accessToken }, redirect: 'error', signal: AbortSignal.timeout(15_000),
      });
      if (!response.ok) throw new Error('Missing Microsoft profile.');
      const profile = await response.json();
      const email = profile.mail || profile.userPrincipalName;
      if (!email || typeof email !== 'string') throw new Error('Missing Microsoft mailbox.');
      const data = {
        email, provider: 'outlook', syncEnabled: true, deltaCursor: null, lastSyncAt: null, tokenExpiry: tokens.tokenExpiry,
        accessToken: enc?.encrypt(tokens.accessToken) ?? tokens.accessToken,
        refreshToken: enc?.encrypt(tokens.refreshToken) ?? tokens.refreshToken,
      };
      await deps.prisma.emailConnection.upsert({
        where: { userId, tenantId }, create: { tenantId, userId, ...data }, update: { ...data, createdAt: new Date() },
      });
      return { success: true };
    } catch {
      return fail(reply, 502, 'OAUTH_FAILED', 'Could not connect Outlook.');
    }
  });
}
