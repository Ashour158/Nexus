import { automaticResponse } from './mail.provider.js';
import { google } from 'googleapis';
import {
  MailProvider,
  ProviderMessage,
  SendMessageInput,
  SendMessageResult,
  normalizeMessageId,
} from './mail.provider.js';

/** Anything that can produce an authorized googleapis auth client. */
export interface AuthFactory {
  (): any;
}

function headerMap(headers: Array<{ name?: string | null; value?: string | null }> | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const h of headers ?? []) if (h.name) out[h.name.toLowerCase()] = h.value ?? '';
  return out;
}

function decodeBody(payload: any): string {
  const parts: any[] = payload?.parts ?? [];
  const walk = (nodes: any[]): string => {
    for (const n of nodes) {
      if (n.mimeType === 'text/plain' && n.body?.data) return Buffer.from(n.body.data, 'base64').toString('utf-8');
      const nested = walk(n.parts ?? []);
      if (nested) return nested;
    }
    return '';
  };
  const fromParts = walk(parts);
  if (fromParts) return fromParts;
  if (payload?.body?.data) return Buffer.from(payload.body.data, 'base64').toString('utf-8');
  return '';
}

function buildRaw(opts: { from: string; to: string; subject: string; body: string; inReplyTo?: string | null; references?: string | null }) {
  const lines = [
    `From: ${opts.from}`,
    `To: ${opts.to}`,
    `Subject: ${opts.subject}`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset="UTF-8"',
  ];
  if (opts.inReplyTo) lines.push(`In-Reply-To: <${normalizeMessageId(opts.inReplyTo)}>`);
  const refs = opts.references ?? opts.inReplyTo;
  if (refs) lines.push(`References: ${refs}`);
  lines.push('', opts.body);
  return Buffer.from(lines.join('\r\n')).toString('base64url');
}

/** Gmail implementation of the mail provider interface. */
export class GmailProvider implements MailProvider {
  readonly name = 'gmail';
  private gmail: any;

  constructor(auth: any, private readonly mailbox: string) {
    this.gmail = google.gmail({ version: 'v1', auth });
  }

  async listMessageIds(opts: { since?: Date | null; max?: number }): Promise<string[]> {
    const res = await this.gmail.users.messages.list({
      userId: 'me',
      maxResults: opts.max ?? 50,
      q: opts.since ? `after:${Math.floor(opts.since.getTime() / 1000)}` : undefined,
    });
    return (res.data.messages ?? []).map((m: any) => m.id).filter(Boolean);
  }

  async getMessage(id: string): Promise<ProviderMessage> {
    const res = await this.gmail.users.messages.get({ userId: 'me', id, format: 'full' });
    const data = res.data;
    const headers = headerMap(data.payload?.headers);
    const from = headers['from'] ?? '';
    const body = decodeBody(data.payload);
    const dateStr = headers['date'];
    return {
      externalId: id,
      providerThreadId: data.threadId ?? id,
      rfcMessageId: normalizeMessageId(headers['message-id']),
      inReplyTo: normalizeMessageId(headers['in-reply-to']),
      automatic: automaticResponse(name => headers[name]),
      references: headers['references'] ?? null,
      subject: headers['subject'] ?? '(no subject)',
      from,
      to: headers['to'] ?? '',
      body,
      snippet: data.snippet ?? body.slice(0, 100),
      isRead: !(data.labelIds?.includes('UNREAD') ?? true),
      isInbound: !from.toLowerCase().includes(this.mailbox.toLowerCase()),
      sentAt: dateStr ? new Date(dateStr) : new Date(),
    };
  }

  async sendMessage(input: SendMessageInput): Promise<SendMessageResult> {
    const raw = buildRaw(input);
    const res = await this.gmail.users.messages.send({ userId: 'me', requestBody: { raw, ...(input.providerThreadId ? { threadId: input.providerThreadId } : {}) } });
    const externalId = res.data.id ?? `sent-${Date.now()}`;
    const fetched = await this.getMessage(externalId).catch(() => null);
    return {
      externalId,
      providerThreadId: res.data.threadId ?? input.providerThreadId ?? externalId,
      rfcMessageId: fetched?.rfcMessageId ?? null,
    };
  }
}
