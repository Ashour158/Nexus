import { extractEmailAddress } from '../providers/mail.provider.js';
import { TOPICS } from '@nexus/kafka';

/**
 * Email events on `nexus.comms.emails`.
 *
 * These are the events three services read: crm-service's engagement-timeline
 * consumer (the email entries on the CRM timeline), cadence-service (exit on
 * reply) and campaign-service. The payload shape is the one the service has
 * always published — it was moved here from lib/enrich.ts when that file was
 * split up, not redesigned.
 */
export interface EventPublisher {
  isConnected: () => boolean;
  publish: (topic: any, event: any) => Promise<void>;
}

export interface EventLogger {
  warn: (...a: unknown[]) => void;
}

export interface StoredEmailEvent {
  tenantId: string;
  /** Our row id for the message (not the provider's). */
  messageId: string;
  threadId: string;
  isInbound: boolean;
  subject: string;
  from: string;
  to: string;
  contactId?: string | null;
  leadId?: string | null;
  cadenceExecutionId?: string;
  automatic?: boolean;
  ownerId?: string;
  rfcMessageId?: string | null;
  parentMessageId?: string;
  dealId?: string | null;
  accountId?: string | null;
  /** Set when the message answers a comm-service meeting email. */
  meetingActivityId?: string | null;
  /** True when this message was threaded onto a stored ancestor. */
  correlated: boolean;
  /**
   * Value for the payload's `isReply`. Defaults to `correlated`, but a message
   * that carries a parent Message-ID we have not stored is still a reply, which
   * is what the pre-split publisher reported.
   */
  isReply?: boolean;
  occurredAt: Date;
}

/**
 * Does a parent Message-ID look like a comm-service meeting id? Returns the
 * activityId. Meeting emails carry `<meeting-{activityId}@nexuscrm>`, so a reply
 * to one belongs on that activity as well as on the thread.
 */
export function meetingActivityIdFromParent(parentId: string): string | null {
  const m = parentId.match(/^meeting-(.+)@nexuscrm$/);
  return m ? m[1] : null;
}

/** First meeting activity referenced by a message's parent ids, if any. */
export function meetingActivityIdFromParents(parentIds: string[]): string | null {
  for (const id of parentIds) {
    const activityId = meetingActivityIdFromParent(id);
    if (activityId) return activityId;
  }
  return null;
}

/**
 * Publish the stored-message events. Same rules as before the split:
 *  - only while the producer is connected;
 *  - only when the message can be attached to something (contact, deal or
 *    meeting), so the timeline is not flooded with unlinked noise;
 *  - an inbound answer to an earlier message also emits `email.replied`, which
 *    is what stops a cadence.
 * Fail-open: an event that cannot be published never breaks ingestion.
 */
export async function publishEmailStored(
  publisher: EventPublisher | null | undefined,
  log: EventLogger | undefined,
  input: StoredEmailEvent
): Promise<{ published: string[] }> {
  const published: string[] = [];
  if (!publisher?.isConnected()) return { published };
  if (!(input.contactId || input.leadId || (input.correlated && input.parentMessageId) || input.cadenceExecutionId || input.dealId || input.meetingActivityId)) return { published };

  const automatic = Boolean(input.automatic || /^(?:re:\s*)?(?:automatic reply|auto[ -]?reply|out of (?:the )?office|ooo|delivery status notification|undeliverable)\b/i.test(input.subject.trim()));
  const signal = {
    automatic, cadenceExecutionId: input.cadenceExecutionId, sender: extractEmailAddress(input.from),
    leadId: input.leadId ?? undefined, ownerId: input.ownerId, rfcMessageId: input.rfcMessageId,
    parentMessageId: input.parentMessageId,
  };
  const type = input.isInbound ? 'email.received' : 'email.sent';
  await publisher
    .publish(TOPICS.EMAILS, {
      type,
      tenantId: input.tenantId,
      payload: {
        ...signal,
        messageId: input.messageId,
        threadId: input.threadId,
        direction: input.isInbound ? 'INBOUND' : 'OUTBOUND',
        subject: input.subject,
        from: input.from,
        to: input.to,
        contactId: input.contactId ?? undefined,
        dealId: input.dealId ?? undefined,
        accountId: input.accountId ?? undefined,
        meetingActivityId: input.meetingActivityId ?? undefined,
        isReply: input.isReply ?? input.correlated,
        occurredAt: input.occurredAt.toISOString(),
      },
    })
    .then(() => published.push(type))
    .catch((err: unknown) => log?.warn({ err, id: input.messageId }, 'comm-events: emit email event failed'));

  // A correlated inbound message is a reply: emit the reply signal so cadences
  // can exit. Separate event; independently fail-open.
  if (input.isInbound && !automatic && input.isReply !== false &&
      (input.correlated || input.meetingActivityId || input.cadenceExecutionId) &&
      (input.contactId || input.leadId || input.cadenceExecutionId)) {
    await publisher
      .publish(TOPICS.EMAILS, {
        type: 'email.replied',
        tenantId: input.tenantId,
        payload: {
          ...signal, direction: 'INBOUND', isReply: true, occurredAt: input.occurredAt.toISOString(),
          messageId: input.messageId,
          threadId: input.threadId,
          contactId: input.contactId,
          dealId: input.dealId ?? undefined,
          meetingActivityId: input.meetingActivityId ?? undefined,
        },
      })
      .then(() => published.push('email.replied'))
      .catch((err: unknown) => log?.warn({ err, id: input.messageId }, 'comm-events: emit reply event failed'));
  }

  return { published };
}
