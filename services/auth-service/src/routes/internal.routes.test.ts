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
const PREVIOUS_TOKEN = 'previous-token-value-0123456789abcdef';

function req(headers: Record<string, unknown>) {
  return { headers } as never;
}

describe('auth-service internal route gate', () => {
  const saved = process.env.INTERNAL_SERVICE_TOKEN;
  const savedPrevious = process.env.INTERNAL_SERVICE_TOKEN_PREVIOUS;
  afterEach(() => {
    if (saved === undefined) delete process.env.INTERNAL_SERVICE_TOKEN;
    else process.env.INTERNAL_SERVICE_TOKEN = saved;
    if (savedPrevious === undefined) delete process.env.INTERNAL_SERVICE_TOKEN_PREVIOUS;
    else process.env.INTERNAL_SERVICE_TOKEN_PREVIOUS = savedPrevious;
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

  /**
   * The rotation window, which is the half of the contract this helper did not have.
   *
   * Against the comparison this file shipped with - `header === process.env.INTERNAL_SERVICE_TOKEN` -
   * the first case below is a 401 from auth-service for a caller that is doing the right thing,
   * while the other seventeen services accept it. That is the fail-before: it fails here, and it
   * fails in the mesh as a rotation that cannot complete without an outage.
   */
  it('accepts the previous token while the rotation window is open', () => {
    process.env.INTERNAL_SERVICE_TOKEN = TOKEN;
    process.env.INTERNAL_SERVICE_TOKEN_PREVIOUS = PREVIOUS_TOKEN;
    expect(verifyServiceToken(req({ 'x-service-token': TOKEN }))).toBe(true);
    expect(verifyServiceToken(req({ 'x-service-token': PREVIOUS_TOKEN }))).toBe(true);
  });

  it('accepts both while the window is being widened, before any sender changes', () => {
    process.env.INTERNAL_SERVICE_TOKEN = PREVIOUS_TOKEN;
    process.env.INTERNAL_SERVICE_TOKEN_PREVIOUS = TOKEN;
    expect(verifyServiceToken(req({ 'x-service-token': PREVIOUS_TOKEN }))).toBe(true);
    expect(verifyServiceToken(req({ 'x-service-token': TOKEN }))).toBe(true);
  });

  it('refuses the previous token once the window is closed', () => {
    process.env.INTERNAL_SERVICE_TOKEN = TOKEN;
    delete process.env.INTERNAL_SERVICE_TOKEN_PREVIOUS;
    expect(verifyServiceToken(req({ 'x-service-token': TOKEN }))).toBe(true);
    expect(verifyServiceToken(req({ 'x-service-token': PREVIOUS_TOKEN }))).toBe(false);
  });
});
