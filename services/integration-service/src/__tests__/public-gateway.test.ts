import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

it('routes the documented OAuth and v1 prefix before the web fallback and keeps internal denials', () => {
  const caddy = readFileSync(new URL('../../../../infrastructure/caddy/Caddyfile', import.meta.url), 'utf8');
  const api = caddy.indexOf('@external_v1 path /api/v1/ext/v1/*');
  expect(api).toBeGreaterThan(0);
  for (const deny of ['respond @internal 404', 'respond @internal_bare 404']) {
    expect(caddy.indexOf(deny)).toBeGreaterThan(0);
    expect(caddy.indexOf(deny)).toBeLessThan(api);
  }
  const proxy = caddy.indexOf('reverse_proxy @external_v1 integration-service:3012');
  expect(proxy).toBeGreaterThan(api);
  expect(proxy).toBeLessThan(caddy.indexOf('reverse_proxy web:3000'));
});
