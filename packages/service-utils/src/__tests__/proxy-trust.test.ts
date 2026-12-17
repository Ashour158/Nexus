import { Resolver } from 'node:dns/promises';
import { afterEach, expect, it, vi } from 'vitest';
import { proxyTrust } from '../proxy-trust.js';

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it('checks the peer as well as the hop cap for both socket families', () => {
  vi.stubEnv('TRUST_PROXY_HOPS', '1');
  vi.stubEnv('TRUST_PROXY_CIDRS', '192.0.2.9, 2001:db8::/64');
  const { trustProxy } = proxyTrust();
  expect(trustProxy('192.0.2.9', 0)).toBe(true);
  expect(trustProxy('::ffff:192.0.2.9', 0)).toBe(true);
  expect(trustProxy('2001:db8::2', 0)).toBe(true);
  expect(trustProxy('192.0.2.9', 1)).toBe(false);
  expect(trustProxy('192.0.2.8', 0)).toBe(false);
  expect(trustProxy('10.0.0.1', 0)).toBe(false);
  vi.stubEnv('TRUST_PROXY_HOPS', '0');
  expect(proxyTrust().trustProxy('192.0.2.9', 0)).toBe(false);
  vi.stubEnv('TRUST_PROXY_CIDRS', '0.0.0.0/0');
  expect(() => proxyTrust()).toThrow('TRUST_PROXY_CIDRS');
});

it('only trusts the current Docker proxy addresses and drops stale records after a failed lookup', async () => {
  vi.useFakeTimers();
  vi.stubEnv('TRUST_PROXY_HOPS', '1');
  vi.stubEnv('TRUST_PROXY_HOSTS', 'caddy');
  vi.stubEnv('TRUST_PROXY_CIDRS', '');
  vi.spyOn(Resolver.prototype, 'resolve4')
    .mockResolvedValueOnce(['172.20.0.8'])
    .mockResolvedValueOnce(['172.20.0.10'])
    .mockRejectedValue(new Error('DNS lookup failed'));
  vi.spyOn(Resolver.prototype, 'resolve6').mockResolvedValue([]);
  const proxy = proxyTrust();
  try {
    await proxy.refresh();
    expect(proxy.trustProxy('172.20.0.8', 0)).toBe(true);
    expect(proxy.trustProxy('172.20.0.9', 0)).toBe(false);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(proxy.trustProxy('172.20.0.8', 0)).toBe(false);
    expect(proxy.trustProxy('172.20.0.10', 0)).toBe(true);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(proxy.trustProxy('172.20.0.10', 0)).toBe(false);
  } finally {
    proxy.close();
  }
  expect(vi.getTimerCount()).toBe(0);
});
