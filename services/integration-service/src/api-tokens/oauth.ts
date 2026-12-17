import { createHash, randomBytes } from 'node:crypto';
import { runInTenantScope } from '@nexus/service-utils';
import { z } from 'zod';
import type { IntegrationPrisma } from '../prisma.js';
import { hashesMatch, hashToken, mintToken } from './token.js';
import { PUBLIC_SCOPES } from './scopes.js';

const lifetime = 3600;
const grant = z.enum(['authorization_code', 'client_credentials']);
const callback = z.string().url().max(2048).refine(raw => {
  const uri = new URL(raw);
  return uri.protocol === 'https:' && !uri.username && !uri.password && !raw.includes('#') &&
    !['code', 'state', 'error'].some(key => uri.searchParams.has(key));
});
export const registration = z.object({
  name: z.string().trim().min(1).max(80),
  scopes: z.array(z.enum(PUBLIC_SCOPES)).min(1),
  grant_types: z.array(grant).min(1).max(2),
  redirect_uris: z.array(callback).max(10).default([]),
}).strict().refine(data => !data.grant_types.includes('authorization_code') || data.redirect_uris.length > 0);

export const authorization = z.object({
  response_type: z.literal('code'),
  client_id: z.string().cuid(),
  redirect_uri: callback,
  state: z.string().min(1).max(1024),
  code_challenge_method: z.literal('S256'),
  code_challenge: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  scope: z.string().min(1).max(2048),
});
export const tokenRequest = z.discriminatedUnion('grant_type', [
  z.object({ grant_type: z.literal('client_credentials'), scope: z.string().max(2048).optional() }).strict(),
  z.object({
    grant_type: z.literal('authorization_code'), code: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
    redirect_uri: callback, code_verifier: z.string().regex(/^[A-Za-z0-9._~-]{43,128}$/),
  }).strict(),
]);

export const challenge = (verifier: string) => createHash('sha256').update(verifier).digest('base64url');

function subset(requested: string | undefined, allowed: string[]) {
  const scopes = [...new Set(requested === undefined ? allowed : requested.trim().split(/ +/))];
  if (!scopes.length || scopes.some(scope => !allowed.includes(scope) || !PUBLIC_SCOPES.some(s => s === scope))) return null;
  return scopes;
}

type Actor = { sub: string; tenantId: string };
const invalidClient = { error: 'invalid_client' } as const;
const invalidGrant = { error: 'invalid_grant' } as const;

export function oauthIssuer(scoped: IntegrationPrisma, pin: IntegrationPrisma) {
  return {
    async create(actor: Actor, input: z.infer<typeof registration>) {
      const secret = randomBytes(32).toString('base64url');
      const client = await scoped.publicOAuthClient.create({
        data: {
          tenantId: actor.tenantId, createdBy: actor.sub, scopes: [...new Set(input.scopes)],
          name: input.name, secretHash: hashToken(secret),
          grantTypes: input.grant_types, redirectUris: input.redirect_uris,
        },
        select: { id: true },
      });
      return { client_id: client.id, client_secret: secret, token_endpoint_auth_method: 'client_secret_basic' };
    },

    async revoke(tenantId: string, id: string) {
      return scoped.$transaction(async tx => {
        const revokedAt = new Date();
        const disabled = await tx.publicOAuthClient.updateMany({
          where: { tenantId, id, revokedAt: null }, data: { revokedAt },
        });
        if (!disabled.count) return false;
        await tx.apiToken.updateMany({ where: { tenantId, oauthClientId: id, revokedAt: null }, data: { revokedAt } });
        return true;
      });
    },

    async authorize(actor: Actor, input: z.infer<typeof authorization>, approve?: boolean) {
      const client = await scoped.publicOAuthClient.findFirst({
        where: { id: input.client_id, tenantId: actor.tenantId, revokedAt: null },
      });
      if (!client || !client.redirectUris.includes(input.redirect_uri) ||
          !client.grantTypes.includes('authorization_code')) return { error: 'invalid_request' };
      const scopes = subset(input.scope, client.scopes);
      if (!scopes) return { error: 'invalid_scope' };
      // GET only previews the request. A decision always needs an explicit
      // authenticated POST, even when the approved scopes are unchanged.
      if (approve === undefined) return { name: client.name, scopes, redirect_uri: input.redirect_uri };
      const redirect = new URL(input.redirect_uri);
      redirect.searchParams.set('state', input.state);
      if (!approve) {
        redirect.searchParams.set('error', 'access_denied');
      } else {
        const code = randomBytes(32).toString('base64url');
        await scoped.publicAuthorizationCode.create({ data: {
          clientId: client.id, tenantId: actor.tenantId, codeHash: hashToken(code), challenge: input.code_challenge,
          redirectUri: input.redirect_uri, authorizedBy: actor.sub, scopes, expiresAt: new Date(Date.now() + 300000),
        } });
        redirect.searchParams.set('code', code);
      }
      return { redirect: redirect.toString() };
    },

    async issue(id: string, secret: string, input: z.infer<typeof tokenRequest>) {
      const secretHash = hashToken(secret);
      // The only unscoped read is pinned to a full secret hash for this
      // transaction. Caller-provided tenant headers never enter this decision.
      const found = await pin.$transaction(async tx => {
        await tx.$queryRaw`SELECT set_config('app.integration_oauth_hash', ${secretHash}, true)`;
        return tx.publicOAuthClient.findFirst({ where: { id, secretHash, revokedAt: null }, select: { tenantId: true } });
      });
      if (!found) return invalidClient;
      const { tenantId } = found;
      return runInTenantScope({ tenantId }, () => scoped.$transaction(async tx => {
        // Revoking a client and issuing a token must serialize on this row.
        await tx.$queryRaw`SELECT id FROM "PublicOAuthClient" WHERE id = ${id} AND "tenantId" = ${tenantId} FOR UPDATE`;
        const client = await tx.publicOAuthClient.findFirst({ where: { tenantId, id, revokedAt: null } });
        if (!client || !hashesMatch(client.secretHash, secretHash)) return invalidClient;
        if (!client.grantTypes.includes(input.grant_type)) return { error: 'unauthorized_client' };
        const now = new Date();
        let codeId: string | null = null;
        let createdBy = 'oauth:' + client.id;
        let scopes: string[] | null;
        if (input.grant_type === 'authorization_code') {
          const code = await tx.publicAuthorizationCode.findFirst({
            where: { tenantId, clientId: id, codeHash: hashToken(input.code) },
          });
          if (!code || input.redirect_uri !== code.redirectUri ||
              !hashesMatch(code.challenge, challenge(input.code_verifier))) return invalidGrant;
          if (code.usedAt) {
            await tx.apiToken.updateMany({
              where: { tenantId, oauthClientId: id, oauthCodeId: code.id, revokedAt: null },
              data: { revokedAt: now },
            });
            return invalidGrant;
          }
          const claim = await tx.publicAuthorizationCode.updateMany({
            where: { tenantId, id: code.id, clientId: id, usedAt: null, expiresAt: { gt: now } },
            data: { usedAt: now },
          });
          if (!claim.count) return invalidGrant;
          scopes = subset(code.scopes.join(' '), client.scopes);
          codeId = code.id;
          createdBy = code.authorizedBy;
        } else {
          scopes = subset(input.scope, client.scopes);
        }
        if (!scopes) return { error: 'invalid_scope' };
        const minted = mintToken();
        await tx.apiToken.create({ data: {
          tenantId, oauthClientId: id, oauthCodeId: codeId, name: 'OAuth ' + client.name, createdBy, scopes,
          tokenHash: minted.tokenHash, tokenPrefix: minted.tokenPrefix, expiresAt: new Date(now.getTime() + lifetime * 1000),
        } });
        return { access_token: minted.token, token_type: 'Bearer', scope: scopes.join(' '), expires_in: lifetime };
      }));
    },
  };
}
