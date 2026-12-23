/** Production requires explicit operator opt-in even when credentials exist. */
export function externalProvidersEnabled(env = process.env): boolean {
  const flag = env.NEXUS_EXTERNAL_PROVIDERS_ENABLED;
  return flag === 'true' || (flag === undefined && env.NODE_ENV !== 'production');
}

// Check the framework's registered pattern rather than raw user-supplied URL text.
export function providerOperation(service: string, method: string, route: string): boolean {
  const path = route.replace(/^\/api\/v1\//, '/');
  const write = !['GET', 'HEAD', 'OPTIONS'].includes(method);
  switch (service) {
    case 'integration-service':
      // This tenant/user-scoped read only accesses the local calendar cache.
      if (method === 'GET' && ['/integrations/calendar/events', '/integrations/calendar/status'].includes(path)) return false;
      return /^\/integrations\/(calendar|email|oauth|sync)(\/|$)/.test(path)
        || (write && /^\/(integrations\/(connections|webhooks)|ext\/(v1\/)?webhooks)(\/|$)/.test(path));
    case 'comm-service':
      return write && /^\/(internal\/(outbox|sms)|outbox|quote-delivery|mail-accounts|sequences\/process-queue|telephony\/(click-to-call|webhook)|whatsapp)(\/|$)/.test(path);
    case 'notification-service':
    case 'chatbot-service':
      return /^\/webhooks\/(whatsapp|telegram)(\/|$)/.test(path);
    case 'campaign-service':
      return write && /^\/campaigns\/[^/]+\/send\/?$/.test(path);
    default:
      return false;
  }
}
