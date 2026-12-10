import { afterEach, describe, expect, it } from 'vitest';
import { verifyServiceToken } from './internal.routes.js';

/**
 * The gate on auth-service's internal routes, tested where the defect was: an unset
 * INTERNAL_SERVICE_TOKEN must refuse, not permit.
 *
 * The first case fails against the helper as it shipped - `if (!expected) return true` -
 * and that is the point of it existing. Every other service in the tree fails closed; this
 * one was the exception, and the exception was justified in a comment by a contract that
 * the service it named does not have.
 */

const TOKEN = 'service-token-value-0123456789abcdef';

function req(headers: Record<string, unknown>) {
  return { headers } as never;
}

describe('auth-service internal route gate', () => {
  const saved = process.env.INTERNAL_SERVICE_TOKEN;
  afterEach(() => {
    if (saved === undefined) delete process.env.INTERNAL_SERVICE_TOKEN;
    else process.env.INTERNAL_SERVICE_TOKEN = saved;
  });

  it('REFUSES a request with no service token when the token is unset (fails closed)', () => {
    delete process.env.INTERNAL_SERVICE_TOKEN;
    expect(verifyServiceToken(req({}))).toBe(false);
  });

  it('refuses a request that presents a token when none is configured', () => {
    delete process.env.INTERNAL_SERVICE_TOKEN;
    expect(verifyServiceToken(req({ 'x-service-token': TOKEN }))).toBe(false);
  });

  it('accepts the matching token when one is configured', () => {
    process.env.INTERNAL_SERVICE_TOKEN = TOKEN;
    expect(verifyServiceToken(req({ 'x-service-token': TOKEN }))).toBe(true);
  });

  it('refuses a wrong token when one is configured', () => {
    process.env.INTERNAL_SERVICE_TOKEN = TOKEN;
    expect(verifyServiceToken(req({ 'x-service-token': 'wrong' }))).toBe(false);
    expect(verifyServiceToken(req({}))).toBe(false);
  });
});
