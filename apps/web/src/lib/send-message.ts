/** An HTTP error or an interrupted connection is never a delivery receipt. */
export async function sendMessageRequest(url: string, body: object, headers: Record<string, string> = {}) {
  const unknown = 'Delivery unconfirmed. Your draft is here. Check sent messages before trying again.';
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  }).catch(() => { throw new Error(unknown); });
  const result = await res.json().catch(() => null);
  if (!res.ok || result?.success !== true) {
    if (res.status >= 500 || res.status === 408 || !result) throw new Error(unknown);
    const reason = typeof result.error === 'string' ? result.error : result.error?.message;
    throw new Error(reason ? 'Message not sent. ' + reason : 'Message not sent. Check the recipient and try again.');
  }
  return result.data;
}

export function replyTarget(messages: Array<{ isInbound: boolean; from: string; to: string }>) {
  return ([...messages].reverse().find(m => m.isInbound)?.from ?? messages.at(-1)?.to ?? '').trim();
}

export function draftKey(user: string | null, thread: string, recipient: string) {
  return JSON.stringify([user, thread, recipient.trim().toLowerCase()]);
}
