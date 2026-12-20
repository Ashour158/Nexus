/**
 * Provider-agnostic mail interface. Everything the sync, threading and send
 * paths need from a mailbox lives here, so the real Gmail implementation and the
 * in-memory stub used by CI are interchangeable.
 */
export interface ProviderMessage {
  /** Provider's own id for the message. */
  externalId: string;
  /** Provider's own thread id. May be wrong for replies (that is why we thread ourselves). */
  providerThreadId: string;
  /** RFC 5322 Message-ID header, brackets stripped. */
  rfcMessageId: string | null;
  /** RFC 5322 In-Reply-To header, brackets stripped. */
  inReplyTo: string | null;
  /** RFC 5322 References header, raw (space separated Message-IDs). */
  references: string | null;
  subject: string;
  from: string;
  to: string;
  body: string;
  snippet: string;
  isRead: boolean;
  isInbound: boolean;
  automatic?: boolean;
  sentAt: Date;
}

export interface SendMessageInput {
  from: string;
  to: string;
  subject: string;
  body: string;
  /** Message-ID of the message being replied to. */
  inReplyTo?: string | null;
  /** Full References chain (space separated). */
  references?: string | null;
  parentExternalId?: string;
  /** Provider thread to append to, when known. */
  providerThreadId?: string | null;
}

export interface SendMessageResult {
  externalId: string;
  providerThreadId: string;
  rfcMessageId: string | null;
}

export interface MailProvider {
  readonly name: string;
  /** Ids of messages at or after `since`, newest first. */
  listMessageIds(opts: { since?: Date | null; max?: number }): Promise<string[]>;
  deltaCursor?(): string;
  getMessage(id: string): Promise<ProviderMessage>;
  sendMessage(input: SendMessageInput): Promise<SendMessageResult>;
}

/** Strip angle brackets / whitespace from a Message-ID. */
export function normalizeMessageId(id: string | null | undefined): string | null {
  if (!id) return null;
  const trimmed = id.trim().replace(/^<|>$/g, '').trim();
  return trimmed || null;
}

/** Pull the bare address out of `Name <addr@host>`. */
export function extractEmailAddress(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const angle = raw.match(/<([^>]+)>/);
  const candidate = (angle ? angle[1] : raw).trim().toLowerCase();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(candidate) ? candidate : null;
}

/**
 * In-memory mail provider for tests and for running the service without Google
 * credentials. `push()` puts a message in the "inbox"; `sent` records what the
 * service sent. `misThreadReplies` mimics a provider that gives every reply its
 * own thread id, which is exactly the case our header-based threading must fix.
 */
export class StubMailProvider implements MailProvider {
  readonly name = 'stub';
  readonly messages = new Map<string, ProviderMessage>();
  readonly sent: SendMessageInput[] = [];
  misThreadReplies = false;
  private seq = 0;

  push(input: Partial<ProviderMessage> & { subject: string; from: string; to: string; body?: string }): ProviderMessage {
    this.seq += 1;
    const externalId = input.externalId ?? `stub-msg-${this.seq}`;
    const providerThreadId =
      input.providerThreadId ?? (this.misThreadReplies ? externalId : input.inReplyTo ? `thread-${input.inReplyTo}` : `thread-${externalId}`);
    const msg: ProviderMessage = {
      externalId,
      providerThreadId,
      rfcMessageId: input.rfcMessageId ?? `${externalId}@stub.local`,
      inReplyTo: input.inReplyTo ?? null,
      references: input.references ?? null,
      subject: input.subject,
      from: input.from,
      to: input.to,
      body: input.body ?? '',
      snippet: (input.body ?? '').slice(0, 100),
      isRead: input.isRead ?? false,
      isInbound: input.isInbound ?? true, automatic: input.automatic,
      sentAt: input.sentAt ?? new Date(),
    };
    this.messages.set(externalId, msg);
    return msg;
  }

  async listMessageIds(opts: { since?: Date | null; max?: number }): Promise<string[]> {
    const all = [...this.messages.values()]
      .filter((m) => !opts.since || m.sentAt.getTime() >= opts.since.getTime())
      .sort((a, b) => b.sentAt.getTime() - a.sentAt.getTime());
    return all.slice(0, opts.max ?? 50).map((m) => m.externalId);
  }

  async getMessage(id: string): Promise<ProviderMessage> {
    const msg = this.messages.get(id);
    if (!msg) throw new Error(`stub: no message ${id}`);
    return msg;
  }

  async sendMessage(input: SendMessageInput): Promise<SendMessageResult> {
    this.sent.push(input);
    this.seq += 1;
    const externalId = `stub-sent-${this.seq}`;
    const rfcMessageId = `${externalId}@stub.local`;
    const providerThreadId = input.providerThreadId ?? `thread-${externalId}`;
    this.messages.set(externalId, {
      externalId,
      providerThreadId,
      rfcMessageId,
      inReplyTo: normalizeMessageId(input.inReplyTo),
      references: input.references ?? null,
      subject: input.subject,
      from: input.from,
      to: input.to,
      body: input.body,
      snippet: input.body.slice(0, 100),
      isRead: true,
      isInbound: false,
      sentAt: new Date(),
    });
    return { externalId, providerThreadId, rfcMessageId };
  }
}

export function automaticResponse(header: (name: string) => string | undefined) {
  const submitted = header('auto-submitted')?.split(';')[0]?.trim().toLowerCase();
  return Boolean((submitted && submitted !== 'no') || header('x-autoreply') || header('x-autorespond')
    || /^(bulk|list|junk|auto_reply)$/i.test(header('precedence') ?? ''));
}
