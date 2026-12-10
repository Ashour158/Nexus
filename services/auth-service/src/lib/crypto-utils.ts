import { createHash, randomBytes } from 'crypto';

export function randomToken(bytes = 32): string {
  return randomBytes(bytes).toString('hex');
}

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

/**
 * The hash a bearer credential is stored as. One function, so the value the
 * issuer writes and the value the consumer binds are the same value: PasswordReset,
 * User.bookingToken, Session and Invitation all store SHA-256 hex and all compare
 * against it, and a second implementation is how one of them ends up not matching.
 */
export function hashToken(token: string): string {
  return sha256Hex(token);
}
