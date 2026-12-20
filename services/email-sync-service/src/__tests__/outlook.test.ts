import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OutlookProvider, graph } from '../providers/outlook.provider.js';
import { makeTestApp, MAILBOX_USER, TENANT, MAILBOX } from '../test/helpers.js';
import { syncMailbox } from '../services/mail-sync.service.js';
import { createFakePrisma } from '../test/fake-prisma.js';

const conn = { tenantId: TENANT, userId: MAILBOX_USER, email: MAILBOX, provider: 'outlook', accessToken: 'tok' };
const tokens = { access_token: 'new', refresh_token: 'rotated', expires_in: 3600 };
const fetcher = vi.fn();
const save = vi.fn();
const page = (values: unknown[], token: string) => Response.json({ value: values, '@odata.deltaLink': graph + '/' + token });

describe('Outlook', () => {
  beforeEach(() => {
    vi.stubEnv('NEXUS_EXTERNAL_PROVIDERS_ENABLED', 'true');
    vi.stubEnv('MAIL_PROVIDER', 'outlook');
    vi.stubEnv('MICROSOFT_CLIENT_ID', 'client');
    vi.stubEnv('MICROSOFT_CLIENT_SECRET', 'secret');
    vi.stubEnv('MICROSOFT_REDIRECT_URI', 'https://app.test/api/email/oauth/outlook/callback');
    vi.stubGlobal('fetch', fetcher.mockReset());
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

  it('binds OAuth state to the initiating user and refuses a missing configuration', async () => {
    const ctx = await makeTestApp({ withConnection: false });
    try {
      const url = '/connection/outlook/';
      const init = () => ctx.app.inject({ method: 'POST', url: url + 'init', headers: ctx.auth });
      const { url: redirect, verifier } = (await init()).json();
      const state = new URL(redirect).searchParams.get('state');
      const payload = { state, verifier, code: 'test' };
      const callback = (headers: Record<string, string>) => ctx.app.inject({ method: 'POST', url: url + 'callback', headers, payload });
      expect((await callback(ctx.authFor('other'))).statusCode).toBe(400);
      expect(fetcher).not.toHaveBeenCalled();
      fetcher.mockResolvedValueOnce(Response.json(tokens)).mockResolvedValueOnce(Response.json({ mail: MAILBOX }));
      expect((await callback(ctx.auth)).statusCode).toBe(200);
      expect(await ctx.prisma.emailConnection.findFirst({ where: { userId: MAILBOX_USER } })).toMatchObject({ email: MAILBOX, provider: 'outlook' });
      vi.stubEnv('MICROSOFT_CLIENT_SECRET', '');
      expect((await init()).statusCode).toBe(503);
    } finally { await ctx.close(); }
  });

  it('prevents outbound calls when providers are disabled even with credentials', async () => {
    vi.stubEnv('NEXUS_EXTERNAL_PROVIDERS_ENABLED', 'false');
    await expect(new OutlookProvider(conn, save).listMessageIds({})).rejects.toThrow('not configured');
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('rotates tokens and resumes both folder cursors across restarts', async () => {
    const prisma = createFakePrisma();
    await prisma.emailConnection.create({ data: conn });
    const provider = new OutlookProvider({ ...conn, refreshToken: 'old', tokenExpiry: new Date(0) }, save);
    const message = { id: 'msg', conversationId: 'thread', internetMessageId: '<id>', from: { emailAddress: { address: 'buyer@example.org' } } };
    fetcher.mockResolvedValueOnce(Response.json(tokens))
      .mockResolvedValueOnce(Response.json({ value: [message, { '@removed': {} }], '@odata.nextLink': graph + '/next' }))
      .mockResolvedValueOnce(page([], 'sent'));
    expect((await syncMailbox({ prisma, provider }, conn)).stored).toBe(1);
    expect(save).toHaveBeenCalledWith(expect.objectContaining({ refreshToken: 'rotated' }));
    const row = await prisma.emailConnection.findFirst({ where: { userId: MAILBOX_USER } });
    fetcher.mockResolvedValueOnce(page([{ ...message, isRead: true }], 'later')).mockResolvedValueOnce(page([], 'sent2'));
    const resumed = new OutlookProvider({ ...conn, deltaCursor: row?.deltaCursor }, save);
    expect((await syncMailbox({ prisma, provider: resumed }, conn)).stored).toBe(0);
    expect(fetcher.mock.calls.slice(-2).map(([url]) => url)).toEqual([graph + '/next', graph + '/sent']);
    expect(await prisma.emailThread.findFirst({ where: { providerThreadId: 'thread' } })).toMatchObject({ isRead: true });
    expect(await prisma.emailMessage.findFirst({ where: { messageId: 'msg' } })).toMatchObject({ isRead: true, rfcMessageId: 'id' });
  });

  it('uses Graph replies and returns the immutable draft ID only after send succeeds', async () => {
    fetcher.mockResolvedValueOnce(Response.json({ id: 'draft' })).mockResolvedValueOnce(new Response(null, { status: 202 }));
    const provider = new OutlookProvider(conn, save);
    expect((await provider.sendMessage({ from: MAILBOX, to: 'buyer@example.org', parentExternalId: 'msg', subject: 'Re', body: 'yes' })).externalId).toBe('draft');
    expect(fetcher.mock.calls.map(([url]) => url)).toEqual([graph + '/messages/msg/createReply', graph + '/messages/draft/send']);
  });
});
