import type { FastifyInstance } from 'fastify';
import { google } from 'googleapis';
import { ServiceDeps } from './types.js';

/**
 * OAuth for Gmail and Google Calendar. These two paths are public (the provider
 * redirects the browser here), so the tenant travels in the signed `state`.
 */
export function registerOauthRoutes(app: FastifyInstance, deps: ServiceDeps, enc?: { encrypt: (v: string) => string }) {
  const { prisma, log } = deps;

  app.get('/oauth/gmail/init', async (req) => {
    const oauth2Client = new google.auth.OAuth2(process.env.GOOGLE_CLIENT_ID, process.env.GOOGLE_CLIENT_SECRET, process.env.GOOGLE_REDIRECT_URI);
    const q = req.query as { userId?: string; tenantId?: string };
    const state = Buffer.from(JSON.stringify({ userId: q.userId ?? '', tenantId: q.tenantId ?? 'default', kind: 'gmail' })).toString('base64url');
    const url = oauth2Client.generateAuthUrl({
      access_type: 'offline',
      scope: ['https://www.googleapis.com/auth/gmail.modify', 'https://www.googleapis.com/auth/gmail.send'],
      state,
    });
    return { url };
  });

  app.get('/oauth/gmail/callback', async (req, reply) => {
    const { code, state } = req.query as { code?: string; state?: string };
    if (!code || !state) return reply.redirect('/settings?tab=integrations&error=oauth_failed');
    let userId: string;
    let tenantId: string;
    try {
      const decoded = JSON.parse(Buffer.from(state, 'base64url').toString('utf-8')) as { userId: string; tenantId: string };
      userId = decoded.userId;
      tenantId = decoded.tenantId;
    } catch {
      return reply.redirect('/settings?tab=integrations&error=oauth_failed');
    }
    const oauth2Client = new google.auth.OAuth2(process.env.GOOGLE_CLIENT_ID, process.env.GOOGLE_CLIENT_SECRET, process.env.GOOGLE_REDIRECT_URI);
    try {
      const { tokens } = await oauth2Client.getToken(code);
      const gmail = google.gmail({ version: 'v1', auth: oauth2Client });
      const profile = await gmail.users.getProfile({ userId: 'me' });
      const email = profile.data.emailAddress ?? '';
      const accessToken = tokens.access_token ? (enc ? enc.encrypt(tokens.access_token) : tokens.access_token) : '';
      const refreshToken = tokens.refresh_token ? (enc ? enc.encrypt(tokens.refresh_token) : tokens.refresh_token) : undefined;
      await prisma.emailConnection.upsert({
        where: { userId },
        update: {
          accessToken,
          refreshToken,
          tokenExpiry: tokens.expiry_date ? new Date(tokens.expiry_date) : undefined,
          email,
          provider: 'gmail',
        },
        create: {
          tenantId,
          userId,
          provider: 'gmail',
          email,
          accessToken,
          refreshToken,
          tokenExpiry: tokens.expiry_date ? new Date(tokens.expiry_date) : undefined,
        },
      });
      return reply.redirect('/settings?tab=integrations&connected=gmail');
    } catch (err: any) {
      log.error({ err: err?.message }, 'Gmail OAuth callback failed');
      return reply.redirect('/settings?tab=integrations&error=oauth_failed');
    }
  });

  app.get('/oauth/gcal/init', async (req) => {
    const oauth2Client = new google.auth.OAuth2(process.env.GOOGLE_CLIENT_ID, process.env.GOOGLE_CLIENT_SECRET, process.env.GOOGLE_REDIRECT_URI);
    const q = req.query as { userId?: string; tenantId?: string; calendarId?: string };
    const state = Buffer.from(
      JSON.stringify({ userId: q.userId ?? '', tenantId: q.tenantId ?? 'default', calendarId: q.calendarId ?? 'primary', kind: 'gcal' })
    ).toString('base64url');
    const url = oauth2Client.generateAuthUrl({
      access_type: 'offline',
      scope: ['https://www.googleapis.com/auth/calendar.events', 'https://www.googleapis.com/auth/calendar.readonly'],
      state,
    });
    return { url };
  });

  app.get('/oauth/gcal/callback', async (req, reply) => {
    const { code, state } = req.query as { code?: string; state?: string };
    if (!code || !state) return reply.redirect('/settings?tab=integrations&error=oauth_failed');
    let userId: string;
    let tenantId: string;
    let calendarId: string;
    try {
      const decoded = JSON.parse(Buffer.from(state, 'base64url').toString('utf-8')) as { userId: string; tenantId: string; calendarId?: string };
      userId = decoded.userId;
      tenantId = decoded.tenantId;
      calendarId = decoded.calendarId ?? 'primary';
    } catch {
      return reply.redirect('/settings?tab=integrations&error=oauth_failed');
    }
    const oauth2Client = new google.auth.OAuth2(process.env.GOOGLE_CLIENT_ID, process.env.GOOGLE_CLIENT_SECRET, process.env.GOOGLE_REDIRECT_URI);
    try {
      const { tokens } = await oauth2Client.getToken(code);
      const cal = google.calendar({ version: 'v3', auth: oauth2Client });
      const primary = await cal.calendars.get({ calendarId });
      const accessToken = tokens.access_token ? (enc ? enc.encrypt(tokens.access_token) : tokens.access_token) : '';
      const refreshToken = tokens.refresh_token ? (enc ? enc.encrypt(tokens.refresh_token) : tokens.refresh_token) : undefined;
      await prisma.calendarConnection.upsert({
        where: {
          tenantId_userId_provider_calendarId: { tenantId, userId, provider: 'google', calendarId },
        },
        update: { accessToken, refreshToken, tokenExpiry: tokens.expiry_date ? new Date(tokens.expiry_date) : undefined },
        create: {
          tenantId,
          userId,
          provider: 'google',
          calendarId,
          email: primary.data.id ?? null,
          accessToken,
          refreshToken,
          tokenExpiry: tokens.expiry_date ? new Date(tokens.expiry_date) : undefined,
        },
      });
      return reply.redirect('/settings?tab=integrations&connected=gcal');
    } catch (err: any) {
      log.error({ err: err?.message }, 'Calendar OAuth callback failed');
      return reply.redirect('/settings?tab=integrations&error=oauth_failed');
    }
  });
}
