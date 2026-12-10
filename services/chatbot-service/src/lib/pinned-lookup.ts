/**
 * Credential lookups for the public widget routes.
 *
 * `POST /api/v1/chat/session/:id/message` and `GET /api/v1/chat/session/:id` carry
 * a per-session token in `x-session-token` and nothing else: no JWT, no embed key,
 * so the tenant is unknown until the conversation row has been read. A plain
 * `findFirst` matches nothing under row-level security, and the visitor gets a 404
 * on their own live chat.
 *
 * So the row is read in ONE transaction that first binds a transaction-local
 * setting to the presented token; the pin policy
 * (prisma/migrations/20261210140000_public_surface_policies) admits exactly the
 * conversation whose "sessionToken" matches it. Everything after that runs in the
 * tenant the row carries, through the tenant-scoped client.
 *
 * The pin is read-only (`WITH CHECK (false)`), and that is a rule, not a detail:
 * nothing but the lookup may run while the setting is live. Writes go through the
 * tenant scope, where tenant_isolation is the policy that applies.
 */
/*
 * RULE: a pin runs on the RAW client, because a pin transaction has no tenant to
 * bind and the tenant-scoped client refuses to open a transaction without one -
 * the policy, not the client, is what limits the read to the row the pin names.
 */
export const CHAT_SESSION_SETTING = 'app.chat_session_token';

/** The slice of a Prisma client this lookup needs (structural: the generated client has no index signature). */
export interface TransactionalClient {
  $transaction: <T>(fn: (tx: TransactionalTransaction) => Promise<T>) => Promise<T>;
}

export interface TransactionalTransaction {
  $queryRawUnsafe: (query: string, ...values: unknown[]) => Promise<unknown>;
  [delegate: string]: any;
}

import type { Prisma } from '../../../../node_modules/.prisma/chatbot-client/index.js';

/** The generated row, so the pin carries every column the routes already use (leadId included). */
export type PinnedConversation = Prisma.ConversationGetPayload<{}>;

/**
 * The WEB conversation a widget session token names, or null.
 *
 * Bounded to channel WEB on purpose: the same token column is null for the
 * messaging channels, and a pin should admit no more than the caller can use.
 */
export async function findWebConversationBySessionToken(
  client: TransactionalClient,
  sessionToken: string
): Promise<PinnedConversation | null> {
  return client.$transaction(async (tx) => {
    await tx.$queryRawUnsafe('SELECT set_config($1, $2, true)', CHAT_SESSION_SETTING, sessionToken);
    return tx.conversation.findFirst({ where: { sessionToken, channel: 'WEB' } });
  });
}
