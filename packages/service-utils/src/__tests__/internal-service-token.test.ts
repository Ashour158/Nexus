import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  currentInternalServiceToken,
  internalServiceTokenCandidates,
  verifyInternalServiceToken,
} from '../internal-service-token.js';

const CURRENT = 'current-token-value-0123456789abcdef';
const PREVIOUS = 'previous-token-value-fedcba9876543210';

describe('internal service token', () => {
  const saved = {
    current: process.env.INTERNAL_SERVICE_TOKEN,
    previous: process.env.INTERNAL_SERVICE_TOKEN_PREVIOUS,
  };
  beforeEach(() => {
    process.env.INTERNAL_SERVICE_TOKEN = CURRENT;
    delete process.env.INTERNAL_SERVICE_TOKEN_PREVIOUS;
  });
  afterEach(() => {
    if (saved.current === undefined) delete process.env.INTERNAL_SERVICE_TOKEN;
    else process.env.INTERNAL_SERVICE_TOKEN = saved.current;
    if (saved.previous === undefined) delete process.env.INTERNAL_SERVICE_TOKEN_PREVIOUS;
    else process.env.INTERNAL_SERVICE_TOKEN_PREVIOUS = saved.previous;
  });

  it('accepts the current token and refuses anything else', () => {
    expect(verifyInternalServiceToken(CURRENT)).toBe(true);
    expect(verifyInternalServiceToken('nope')).toBe(false);
    expect(verifyInternalServiceToken('')).toBe(false);
    expect(verifyInternalServiceToken(undefined)).toBe(false);
    // A repeated header arrives as an array; that is a refusal, not a coercion.
    expect(verifyInternalServiceToken([CURRENT])).toBe(false);
  });

  it('FAILS CLOSED when no token is configured - the auth-service branch that used to return true', () => {
    delete process.env.INTERNAL_SERVICE_TOKEN;
    expect(verifyInternalServiceToken(CURRENT)).toBe(false);
    expect(verifyInternalServiceToken('')).toBe(false);
    expect(internalServiceTokenCandidates()).toEqual([]);
  });

  it('accepts the previous token while a rotation window is open', () => {
    process.env.INTERNAL_SERVICE_TOKEN_PREVIOUS = PREVIOUS;
    expect(internalServiceTokenCandidates()).toEqual([CURRENT, PREVIOUS]);
    expect(verifyInternalServiceToken(CURRENT)).toBe(true);
    expect(verifyInternalServiceToken(PREVIOUS)).toBe(true);
    // Both branches above actually ran, which is the point of a dual-accept window.
  });

  it('still refuses a wrong token while a rotation window is open', () => {
    process.env.INTERNAL_SERVICE_TOKEN_PREVIOUS = PREVIOUS;
    expect(verifyInternalServiceToken('wrong-token-value-0000000000000000')).toBe(false);
    expect(verifyInternalServiceToken(CURRENT.slice(0, -1))).toBe(false);
  });

  it('closes the window when the previous token is cleared', () => {
    process.env.INTERNAL_SERVICE_TOKEN_PREVIOUS = PREVIOUS;
    expect(verifyInternalServiceToken(PREVIOUS)).toBe(true);
    delete process.env.INTERNAL_SERVICE_TOKEN_PREVIOUS;
    expect(verifyInternalServiceToken(PREVIOUS)).toBe(false);
  });

  it('does not let an empty previous token become an accepted empty header', () => {
    process.env.INTERNAL_SERVICE_TOKEN_PREVIOUS = '   ';
    expect(internalServiceTokenCandidates()).toEqual([CURRENT]);
    expect(verifyInternalServiceToken('')).toBe(false);
  });

  it('gives outbound calls the current token, never the previous one', () => {
    process.env.INTERNAL_SERVICE_TOKEN_PREVIOUS = PREVIOUS;
    expect(currentInternalServiceToken()).toBe(CURRENT);
    delete process.env.INTERNAL_SERVICE_TOKEN;
    expect(() => currentInternalServiceToken()).toThrow(/INTERNAL_SERVICE_TOKEN is not set/);
  });
});
