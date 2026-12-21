import { createHash, randomBytes } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { google } from 'googleapis';
import { externalProvidersEnabled } from '@nexus/service-utils';
import { fail, selfOnly, tenantOf, type ServiceDeps } from './types.js';

export function registerOauthRoutes(app: FastifyInstance, deps: ServiceDeps, enc?: { encrypt: (v: string) => string }) {
  const { prisma } = deps;
  for (const kind of ['gmail', 'gcal']) {
    const client = () => {
      const redirect = kind === 'gmail' ? process.env.GOOGLE_REDIRECT_URI : process.env.GOOGLE_CALENDAR_REDIRECT_URI;
      const mode = kind === 'gmail' ? process.env.MAIL_PROVIDER : process.env.CALENDAR_PROVIDER;
      if (!externalProvidersEnabled() || mode === 'stub' || !process.env.GOOGLE_CLIENT_ID ||
        !process.env.GOOGLE_CLIENT_SECRET || !redirect) return null;
      return new google.auth.OAuth2(process.env.GOOGLE_CLIENT_ID, process.env.GOOGLE_CLIENT_SECRET, redirect);
    };
    const hash = (value: string) => createHash('sha256').update(value).digest('base64url');
    const stateFor = (tenant: string, user: string, verifier: string) => hash(JSON.stringify([tenant, user, kind, verifier]));
    app.post('/connection/' + kind + '/init', async (req, reply) => {
      const user = selfOnly(req, reply);
      if (!user) return reply;
      const oauth = client();
      if (!oauth) return fail(reply, 503, 'NOT_CONFIGURED', 'Google OAuth is disabled.');
      const verifier = randomBytes(32).toString('base64url');
      const url = new URL(oauth.generateAuthUrl({
        access_type: 'offline', prompt: 'consent',
        scope: (kind === 'gmail' ? ['gmail.modify','gmail.send'] : ['calendar.events','calendar.readonly'])
          .map(permission => 'https://www.googleapis.com/auth/' + permission),
        state: stateFor(tenantOf(req), user, verifier),
      }));
      url.searchParams.set('code_challenge_method', 'S256');
      url.searchParams.set('code_challenge', hash(verifier));
      return reply.header('cache-control', 'no-store').send({ url: url.toString(), verifier });
    });
    app.post('/connection/' + kind + '/callback', async (req, reply) => {
      const userId = selfOnly(req, reply);
      if (!userId) return reply;
      const tenantId = tenantOf(req);
      const { code, state, verifier } = (req.body ?? {}) as Record<string, unknown>;
      if (!code || typeof code !== 'string' || !verifier || typeof verifier !== 'string' ||
        state !== stateFor(tenantId, userId, verifier)) return fail(reply, 400, 'INVALID_STATE', 'Reconnect Google.');
      const oauth = client();
      if (!oauth) return fail(reply, 503, 'NOT_CONFIGURED', 'Google OAuth is disabled.');
      try {
        const { tokens } = await oauth.getToken({ code, codeVerifier: verifier });
        if (!tokens.access_token || !tokens.refresh_token) throw new Error('Incomplete credentials');
        oauth.setCredentials(tokens);
        const credentials = {
          accessToken: enc?.encrypt(tokens.access_token) ?? tokens.access_token,
          refreshToken: enc?.encrypt(tokens.refresh_token) ?? tokens.refresh_token,
          tokenExpiry: tokens.expiry_date ? new Date(tokens.expiry_date) : null,
          createdAt: new Date(), lastSyncAt: null, syncEnabled: true,
        };
        if (kind === 'gmail') {
          const profile = await google.gmail({ version: 'v1', auth: oauth }).users.getProfile({ userId: 'me' });
          const email = profile.data.emailAddress;
          if (!email) throw new Error('Missing email');
          const data = { ...credentials, email, provider: 'gmail', deltaCursor: null };
          await prisma.emailConnection.upsert({ where: { userId, tenantId }, update: data, create: { tenantId, userId, ...data } });
        } else {
          const calendarId = 'primary';
          const primary = await google.calendar({ version: 'v3', auth: oauth }).calendars.get({ calendarId });
          const key = { tenantId, userId, provider: 'google', calendarId };
          const data = { ...credentials, syncToken: null, email: primary.data.id ?? null };
          await prisma.calendarConnection.upsert({
            where: { tenantId_userId_provider_calendarId: key }, update: data, create: { ...key, ...data },
          });
        }
        return { success: true };
      } catch {
        return fail(reply, 502, 'OAUTH_FAILED', 'Could not connect Google.');
      }
    });
  }
}
