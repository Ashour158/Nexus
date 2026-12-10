/**
 * Install the outbound-HTTP stub BEFORE the module graph loads.
 *
 * WHY A SETUP FILE AND NOT THE HARNESS: the app does not use global fetch directly.
 * It goes through NexusHttpClient, which captures its implementation at construction
 * (packages/service-utils/src/http-client.ts: `this.fetchFn = opts.fetchFn ??
 * globalThis.fetch`). A stub installed inside buildChatbotApp runs after the client
 * has already captured the real fetch, so the suite reaches api.telegram.org and
 * graph.facebook.com for real and passes or fails by whether the vendor answers.
 * A stub at the wrong boundary is the same as no stub.
 *
 * This file is listed in the chatbot-service vitest config, so it runs before any
 * test module in this project is imported, and every client built afterwards
 * captures the stub. It is scoped to this project and inherited by no other.
 */

export interface OutboundCall {
  url: string;
  method: string;
  body: string | null;
}

const calls: OutboundCall[] = [];
(globalThis as unknown as { __outboundCalls: OutboundCall[] }).__outboundCalls = calls;

const realFetch = globalThis.fetch;

globalThis.fetch = (async (input: unknown, init?: { method?: string; body?: unknown }) => {
  const url =
    typeof input === 'string'
      ? input
      : input instanceof URL
        ? input.toString()
        : String((input as { url?: string })?.url ?? input);
  const body =
    typeof init?.body === 'string' ? init.body : init?.body === undefined ? null : String(init.body);
  calls.push({ url, method: (init?.method ?? 'GET').toUpperCase(), body });
  return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}) as typeof fetch;

// Exposed so a suite can assert the real transport was never reached.
(globalThis as unknown as { __realFetch: typeof fetch }).__realFetch = realFetch;
