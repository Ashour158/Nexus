import { BusinessRuleError } from '@nexus/service-utils';

// Never derive a bearer link from the incoming Host or forwarded headers.
export function publicOrigin(configured = process.env.FRONTEND_URL): string {
  const domain = process.env.DOMAIN?.trim();
  const production = process.env.NODE_ENV === 'production';
  const input = configured?.trim() || (domain ? 'https://' + domain : '');
  if (!input && !production) {
    return 'http://localhost:3100';
  }
  const invalid = () => new BusinessRuleError('Configure a public HTTPS workspace URL before sending account links.');
  let url: URL;
  try { url = new URL(input); } catch { throw invalid(); }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if ((url.protocol !== 'https:' && !(local && !production && url.protocol === 'http:')) ||
      (production && local) || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw invalid();
  }
  return url.origin;
}
