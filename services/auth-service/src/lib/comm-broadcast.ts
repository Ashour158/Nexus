/**
 * The password-reset path asks comm-service to queue an email. The call sits on
 * the login/reset request, so it needs a deadline: a comm-service that accepts the
 * connection and never answers would otherwise hold the request for undici's 300 s
 * default, and the local outbox fallback that follows it would never run.
 *
 * Five seconds, because the fallback (writing the event to the local outbox for the
 * relay) is the thing that must happen next: waiting longer buys nothing the
 * fallback does not already cover.
 */
export const EMAIL_BROADCAST_TIMEOUT_MS = 5000;

export interface EmailBroadcastOptions {
  commUrl: string;
  internalToken: string;
  body: unknown;
  /** Override for tests; production uses EMAIL_BROADCAST_TIMEOUT_MS. */
  timeoutMs?: number;
}

/** POST the broadcast to comm-service. Rejects on a timeout instead of waiting. */
export async function postEmailBroadcast(opts: EmailBroadcastOptions): Promise<Response> {
  return fetch(`${opts.commUrl}/api/v1/internal/outbox/email-broadcast`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-service-token': opts.internalToken,
    },
    body: JSON.stringify(opts.body),
    signal: AbortSignal.timeout(opts.timeoutMs ?? EMAIL_BROADCAST_TIMEOUT_MS),
  });
}
