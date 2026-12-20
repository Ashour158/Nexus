import { automaticResponse } from './mail.provider.js';
import { externalProvidersEnabled } from '@nexus/service-utils';
import type { MailConn } from '../routes/types.js';
import { normalizeMessageId, type MailProvider, type ProviderMessage, type SendMessageInput } from './mail.provider.js';

export const graph = 'https://graph.microsoft.com/v1.0/me';
export const scope = 'offline_access User.Read Mail.ReadWrite Mail.Send';
const fields = 'id,conversationId,subject,from,toRecipients,internetMessageId,internetMessageHeaders,body,bodyPreview,isRead,sentDateTime,receivedDateTime';

export function microsoftConfig() {
  if (!externalProvidersEnabled() || process.env.MAIL_PROVIDER === 'stub') return null;
  const client_id = process.env.MICROSOFT_CLIENT_ID?.trim();
  const client_secret = process.env.MICROSOFT_CLIENT_SECRET?.trim();
  const redirect_uri = process.env.MICROSOFT_REDIRECT_URI?.trim();
  const tenant = process.env.MICROSOFT_TENANT_ID?.trim() || 'common';
  if (!client_id || !client_secret || !redirect_uri || !/^[\w.-]+$/.test(tenant)) return null;
  return { client_id, client_secret, redirect_uri, authority: 'https://login.microsoftonline.com/' + tenant + '/oauth2/v2.0/' };
}

type Tokens = { accessToken: string; refreshToken: string; tokenExpiry: Date };
export async function microsoftTokens(grant: { code: string; code_verifier: string } | { refresh_token: string }): Promise<Tokens> {
  const config = microsoftConfig();
  if (!config) throw new Error('Outlook is not configured.');
  const { authority, ...params } = config;
  const response = await fetch(authority + 'token', {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15_000),
    body: new URLSearchParams({ ...params, ...grant, scope, grant_type: 'code' in grant ? 'authorization_code' : 'refresh_token' }),
  });
  if (!response.ok) throw new Error('Microsoft authorization failed. Reconnect Outlook.');
  const data = await response.json();
  const refreshToken = data.refresh_token || ('refresh_token' in grant && grant.refresh_token);
  if (!data.access_token || !refreshToken || !(data.expires_in > 0)) throw new Error('Missing Microsoft credentials.');
  return { accessToken: data.access_token, refreshToken, tokenExpiry: new Date(Date.now() + data.expires_in * 1000) };
}

type Address = { emailAddress?: { address?: string } };
type Message = {
  id: string; conversationId?: string; internetMessageId?: string; subject?: string; isRead?: boolean;
  internetMessageHeaders?: { name: string; value: string }[];
  from?: Address; toRecipients?: Address[]; body?: { content: string }; bodyPreview?: string;
  sentDateTime?: string; receivedDateTime?: string; '@removed'?: unknown;
};

export class OutlookProvider implements MailProvider {
  readonly name = 'outlook';
  private readonly batch = new Map<string, ProviderMessage>();
  private links: Record<string, string> = {};

  constructor(private readonly conn: MailConn, private readonly save: (tokens: Tokens) => Promise<void>) {
    if (conn.deltaCursor) this.links = JSON.parse(conn.deltaCursor);
  }

  private async refresh() {
    if (!this.conn.refreshToken) throw new Error('Reconnect Outlook.');
    const tokens = await microsoftTokens({ refresh_token: this.conn.refreshToken });
    await this.save(tokens);
    Object.assign(this.conn, tokens);
  }

  private async request(url: string, body?: object | null, pageSize?: number) {
    if (!microsoftConfig()) throw new Error('Outlook is not configured.');
    if (new URL(url).origin !== 'https://graph.microsoft.com') throw new Error('Invalid Graph link');
    if (!this.conn.accessToken || (this.conn.tokenExpiry && this.conn.tokenExpiry.getTime() < Date.now() + 60_000)) await this.refresh();
    const perform = () => fetch(url, {
      method: body === undefined ? 'GET' : 'POST', redirect: 'error', signal: AbortSignal.timeout(20_000),
      headers: {
        authorization: 'Bearer ' + this.conn.accessToken, 'content-type': 'application/json',
        Prefer: 'IdType="ImmutableId"' + (pageSize ? ', odata.maxpagesize=' + pageSize : ''),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    let response = await perform();
    if (response.status === 401) {
      await this.refresh();
      response = await perform();
    }
    return response;
  }

  // One bounded page from each folder per poll. Save nextLink as well as
  // deltaLink so a large backfill can resume safely after a restart.
  async listMessageIds(opts: { max?: number; since?: Date | null }) {
    this.batch.clear();
    const size = Math.max(1, Math.floor((opts.max ?? 50) / 2));
    for (const folder of ['inbox', 'sentitems']) {
      const start = graph + '/mailFolders/' + folder + '/messages/delta?$select=' + fields;
      let response = await this.request(this.links[folder] || start, undefined, size);
      if (response.status === 410 && this.links[folder]) response = await this.request(start, undefined, size);
      if (!response.ok) throw new Error('Graph sync failed (' + response.status + ')');
      const page = await response.json();
      const link = page['@odata.nextLink'] || page['@odata.deltaLink'];
      if (!link || !Array.isArray(page.value)) throw new Error('Incomplete Graph delta page.');
      this.links[folder] = link;
      for (const msg of page.value as Message[]) {
        // Keep CRM history when a message moves or is removed from Outlook.
        if (msg['@removed']) continue;
        if (!msg.id) throw new Error('Invalid Graph message.');
        const header = (name: string) => msg.internetMessageHeaders?.find(h => h.name.toLowerCase() === name)?.value;
        this.batch.set(msg.id, {
          externalId: msg.id, providerThreadId: msg.conversationId || msg.id,
          rfcMessageId: normalizeMessageId(msg.internetMessageId), inReplyTo: normalizeMessageId(header('in-reply-to')),
          automatic: automaticResponse(header),
          references: header('references') ?? null, subject: msg.subject ?? '',
          from: msg.from?.emailAddress?.address ?? '', to: msg.toRecipients?.[0]?.emailAddress?.address ?? '',
          body: msg.body?.content ?? '', snippet: msg.bodyPreview ?? '', isRead: Boolean(msg.isRead),
          isInbound: folder === 'inbox', sentAt: new Date(msg.sentDateTime || msg.receivedDateTime || Date.now()),
        });
      }
    }
    return [...this.batch.keys()];
  }

  deltaCursor() { return JSON.stringify(this.links); }

  async getMessage(id: string) {
    const msg = this.batch.get(id);
    if (!msg) throw new Error('Message missing from Graph batch.');
    return msg;
  }

  async sendMessage(input: SendMessageInput) {
    // Sending a draft with immutable IDs gives us the ID Sent Items will
    // return on the next sync, preventing duplicate outbound CRM activities.
    const message = {
      subject: input.subject, body: { contentType: 'HTML', content: input.body },
      toRecipients: [{ emailAddress: { address: input.to } }],
    };
    const draft = input.parentExternalId
      ? await this.request(graph + '/messages/' + encodeURIComponent(input.parentExternalId) + '/createReply', { message })
      : await this.request(graph + '/messages', message);
    if (!draft.ok) throw new Error('Outlook could not create the draft.');
    const data: Message = await draft.json();
    if (!data.id) throw new Error('Missing Outlook draft ID.');
    const sent = await this.request(graph + '/messages/' + encodeURIComponent(data.id) + '/send', null);
    if (!sent.ok) throw new Error('Outlook did not accept the message.');
    return { externalId: data.id, providerThreadId: data.conversationId || input.providerThreadId || data.id,
      rfcMessageId: normalizeMessageId(data.internetMessageId) };
  }
}
