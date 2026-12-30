import { afterEach, expect, it, vi } from 'vitest';
import { publicOrigin } from './public-origin.js';

afterEach(() => vi.unstubAllEnvs());

it('requires a trusted HTTPS origin even in a production pilot', () => {
  vi.stubEnv('NODE_ENV', 'production');
  vi.stubEnv('NEXUS_REGISTRATION_MODE', 'pilot');
  vi.stubEnv('DOMAIN', '');
  for (const value of ['', 'https://', 'https://localhost', 'http://localhost:3100',
    'http://example.test', 'https://user@example.test', 'https://example.test/other']) {
    expect(() => publicOrigin(value)).toThrow(/public HTTPS/);
  }
  expect(publicOrigin('https://example.test/')).toBe('https://example.test');
  vi.stubEnv('DOMAIN', 'pilot.example.test');
  expect(publicOrigin('')).toBe('https://pilot.example.test');
});
